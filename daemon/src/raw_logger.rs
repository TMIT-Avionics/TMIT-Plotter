use bytes::Bytes;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tracing::{error, info, warn};

pub const MAGIC_HEADER: &[u8; 4] = b"TMIT";
pub const CURRENT_VERSION: u16 = 1;
pub const HEADER_SIZE: usize = 36;
pub const MAX_LOGGED_CHUNK_LEN: usize = 64 * 1024; // 64 KB safety limit for chunk records

static DAEMON_START_INSTANT: OnceLock<Instant> = OnceLock::new();

pub fn get_daemon_start_instant() -> Instant {
    *DAEMON_START_INSTANT.get_or_init(Instant::now)
}

#[derive(Debug, Clone)]
pub struct RawChunk {
    pub monotonic_ns: u64,
    pub wall_clock_ns: u64,
    pub data: Bytes,
}

impl RawChunk {
    pub fn new(data: Bytes) -> Self {
        let wall_clock_ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);

        let monotonic_ns = get_daemon_start_instant().elapsed().as_nanos() as u64;

        Self {
            monotonic_ns,
            wall_clock_ns,
            data,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RawLoggerConfig {
    pub session_dir: PathBuf,
    pub flush_interval_ms: u64,
    pub flush_byte_threshold: usize,
    pub fsync_interval_ms: u64,
    pub channel_capacity: usize,
}

impl Default for RawLoggerConfig {
    fn default() -> Self {
        Self {
            session_dir: PathBuf::from("data/sessions"),
            flush_interval_ms: 50,
            flush_byte_threshold: 4096,
            fsync_interval_ms: 1000,
            channel_capacity: 1024,
        }
    }
}

pub struct RawLoggerMetrics {
    pub bytes_written: AtomicU64,
    pub chunks_written: AtomicU64,
    pub dropped_chunks: AtomicU64,
    pub dropped_bytes: AtomicU64,
}

impl RawLoggerMetrics {
    pub fn new() -> Self {
        Self {
            bytes_written: AtomicU64::new(0),
            chunks_written: AtomicU64::new(0),
            dropped_chunks: AtomicU64::new(0),
            dropped_bytes: AtomicU64::new(0),
        }
    }
}

/// Compute a 16-byte schema hash from schema content or schema string.
pub fn compute_schema_hash(schema_content: &[u8]) -> [u8; 16] {
    let mut hasher = Sha256::new();
    hasher.update(schema_content);
    let full_hash = hasher.finalize();
    let mut hash16 = [0u8; 16];
    hash16.copy_from_slice(&full_hash[..16]);
    hash16
}

#[derive(Clone)]
pub struct RawLoggerHandle {
    pub sender: flume::Sender<RawChunk>,
    pub metrics: Arc<RawLoggerMetrics>,
    session_path: PathBuf,
}

impl RawLoggerHandle {
    pub fn session_path(&self) -> &Path {
        &self.session_path
    }

    /// Non-blocking send: never stalls the caller (serial reader).
    pub fn log_chunk(&self, chunk: RawChunk) -> bool {
        match self.sender.try_send(chunk) {
            Ok(_) => true,
            Err(flume::TrySendError::Full(c)) => {
                let dropped_len = c.data.len() as u64;
                self.metrics.dropped_chunks.fetch_add(1, Ordering::Relaxed);
                self.metrics.dropped_bytes.fetch_add(dropped_len, Ordering::Relaxed);
                error!(
                    "RAW LOGGER OVERRUN: Queue full! Dropped chunk ({} bytes). Total dropped chunks: {}",
                    dropped_len,
                    self.metrics.dropped_chunks.load(Ordering::Relaxed)
                );
                false
            }
            Err(flume::TrySendError::Disconnected(_)) => {
                error!("RAW LOGGER ERROR: Logger thread has terminated!");
                false
            }
        }
    }

    /// Enqueue a flush sentinel and request an immediate disk fsync.
    pub fn flush_sync(&self) {
        let sentinel = RawChunk {
            monotonic_ns: 0,
            wall_clock_ns: 0,
            data: bytes::Bytes::new(),
        };
        let _ = self.sender.send(sentinel);
    }
}

pub struct RawLogger;

impl RawLogger {
    /// Spawns the dedicated raw logging thread.
    pub fn start(config: RawLoggerConfig, schema_content: &[u8]) -> io::Result<(RawLoggerHandle, std::thread::JoinHandle<()>)> {
        if !config.session_dir.exists() {
            fs::create_dir_all(&config.session_dir)?;
        }

        let now = chrono::Local::now();
        let filename = format!("session-{}.bin", now.format("%Y%m%d-%H%M%S"));
        let session_path = config.session_dir.join(filename);

        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&session_path)?;

        let (sender, receiver) = flume::bounded::<RawChunk>(config.channel_capacity);
        let metrics = Arc::new(RawLoggerMetrics::new());
        let metrics_clone = Arc::clone(&metrics);
        let path_clone = session_path.clone();

        let schema_hash = compute_schema_hash(schema_content);
        let start_time_ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);

        let thread_handle = std::thread::spawn(move || {
            let mut writer = BufWriter::with_capacity(16 * 1024, file);

            // Write 36-byte Session Header
            // [Magic: 4B][Version: 2B][Schema Hash: 16B][Start Time ns: 8B][Reserved: 6B]
            let mut header = [0u8; HEADER_SIZE];
            header[0..4].copy_from_slice(MAGIC_HEADER);
            header[4..6].copy_from_slice(&CURRENT_VERSION.to_le_bytes());
            header[6..22].copy_from_slice(&schema_hash);
            header[22..30].copy_from_slice(&start_time_ns.to_le_bytes());
            // header[30..36] is reserved zeros
            if let Err(e) = writer.write_all(&header) {
                error!("Failed to write session header: {:?}", e);
                return;
            }

            let mut accumulated_bytes = 0;
            let mut last_flush = Instant::now();
            let mut last_fsync = Instant::now();
            let flush_interval = Duration::from_millis(config.flush_interval_ms);
            let fsync_interval = Duration::from_millis(config.fsync_interval_ms);

            loop {
                // Poll with timeout to enforce timed flushing even without incoming data
                match receiver.recv_timeout(Duration::from_millis(10)) {
                    Ok(chunk) => {
                        if chunk.data.is_empty() {
                            let _ = writer.flush();
                            if let Ok(file_ref) = writer.get_ref().try_clone() {
                                let _ = file_ref.sync_all();
                            }
                            continue;
                        }
                        let chunk_len = chunk.data.len() as u32;
                        // Record framing: [monotonic_ns: 8B][wall_clock_ns: 8B][length: 4B][payload]
                        let mut record_header = [0u8; 20];
                        record_header[0..8].copy_from_slice(&chunk.monotonic_ns.to_le_bytes());
                        record_header[8..16].copy_from_slice(&chunk.wall_clock_ns.to_le_bytes());
                        record_header[16..20].copy_from_slice(&chunk_len.to_le_bytes());

                        if let Err(e) = writer.write_all(&record_header) {
                            error!("Write record header error: {:?}", e);
                            break;
                        }
                        if let Err(e) = writer.write_all(&chunk.data) {
                            error!("Write record payload error: {:?}", e);
                            break;
                        }

                        let total_record_len = 20 + chunk_len as usize;
                        accumulated_bytes += total_record_len;
                        metrics_clone.bytes_written.fetch_add(total_record_len as u64, Ordering::Relaxed);
                        metrics_clone.chunks_written.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(flume::RecvTimeoutError::Timeout) => {
                        // Timeout: check flush/fsync intervals
                    }
                    Err(flume::RecvTimeoutError::Disconnected) => {
                        // Channel sender dropped, graceful shutdown
                        info!("Raw logger received shutdown signal. Flushing remaining data...");
                        break;
                    }
                }

                let now_instant = Instant::now();

                // 1. Buffer Flush Check (50 ms or 4 KB)
                if accumulated_bytes >= config.flush_byte_threshold || now_instant.duration_since(last_flush) >= flush_interval {
                    if let Err(e) = writer.flush() {
                        warn!("Raw logger flush warning: {:?}", e);
                    }
                    accumulated_bytes = 0;
                    last_flush = now_instant;
                }

                // 2. OS Hard Fsync Check (1.0 s)
                // Guarantee user-space buffer is flushed into OS page cache before syncing data
                if now_instant.duration_since(last_fsync) >= fsync_interval {
                    let _ = writer.flush();
                    if let Ok(file_ref) = writer.get_ref().try_clone() {
                        let _ = file_ref.sync_data();
                    }
                    last_fsync = now_instant;
                }
            }

            // Final flush & sync on thread exit
            let _ = writer.flush();
            if let Ok(file_ref) = writer.get_ref().try_clone() {
                let _ = file_ref.sync_all();
            }
            info!("Raw logger thread terminated cleanly. File: {:?}", path_clone);
        });

        let handle = RawLoggerHandle {
            sender,
            metrics,
            session_path,
        };

        Ok((handle, thread_handle))
    }
}

// ---------------------------------------------------------------------------
// Session Reader & Verification Helper
// ---------------------------------------------------------------------------

#[derive(Debug)]
pub struct SessionHeader {
    pub version: u16,
    pub schema_hash: [u8; 16],
    pub start_time_ns: u64,
}

#[derive(Debug)]
pub struct LoggedRecord {
    pub monotonic_ns: u64,
    pub wall_clock_ns: u64,
    pub data: Vec<u8>,
}

pub struct SessionReader;

impl SessionReader {
    /// Reads and validates a session file, recovering all complete records up to any crash boundary.
    pub fn read_file(path: &Path) -> io::Result<(SessionHeader, Vec<LoggedRecord>)> {
        let file = File::open(path)?;
        let mut reader = BufReader::new(file);

        let mut header_buf = [0u8; HEADER_SIZE];
        reader.read_exact(&mut header_buf)?;

        if &header_buf[0..4] != MAGIC_HEADER {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Invalid session magic"));
        }

        let version = u16::from_le_bytes([header_buf[4], header_buf[5]]);
        let mut schema_hash = [0u8; 16];
        schema_hash.copy_from_slice(&header_buf[6..22]);
        let start_time_ns = u64::from_le_bytes(header_buf[22..30].try_into().unwrap_or([0; 8]));

        let header = SessionHeader {
            version,
            schema_hash,
            start_time_ns,
        };

        let mut records = Vec::new();
        let mut record_hdr = [0u8; 20];

        loop {
            match reader.read_exact(&mut record_hdr) {
                Ok(_) => {
                    let monotonic_ns = u64::from_le_bytes(record_hdr[0..8].try_into().unwrap_or([0; 8]));
                    let wall_clock_ns = u64::from_le_bytes(record_hdr[8..16].try_into().unwrap_or([0; 8]));
                    let length = u32::from_le_bytes(record_hdr[16..20].try_into().unwrap_or([0; 4])) as usize;

                    // Safety limit: if crash corrupted length header to enormous value, stop safely
                    if length > MAX_LOGGED_CHUNK_LEN {
                        warn!("Corrupt chunk length ({} bytes) exceeds limit. Halting recovery.", length);
                        break;
                    }

                    let mut payload = vec![0u8; length];
                    if let Err(_) = reader.read_exact(&mut payload) {
                        // Incomplete record at EOF (e.g. crash during write)
                        warn!("Truncated record payload encountered at EOF. Recovered {} valid records.", records.len());
                        break;
                    }

                    records.push(LoggedRecord {
                        monotonic_ns,
                        wall_clock_ns,
                        data: payload,
                    });
                }
                Err(ref e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                    // Clean EOF reached
                    break;
                }
                Err(e) => return Err(e),
            }
        }

        Ok((header, records))
    }
}
