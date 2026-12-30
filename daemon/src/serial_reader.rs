use crate::raw_logger::{RawChunk, RawLoggerHandle};
use bytes::Bytes;
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tracing::{error, info, warn};

#[derive(Debug, Clone)]
pub struct SerialConfig {
    pub port_name: String,
    pub baud_rate: u32,
    pub initial_backoff_ms: u64,
    pub max_backoff_ms: u64,
}

impl Default for SerialConfig {
    fn default() -> Self {
        Self {
            port_name: "/dev/ttyUSB0".to_string(),
            baud_rate: 115_200,
            initial_backoff_ms: 100,
            max_backoff_ms: 2000,
        }
    }
}

/// Enumerate all available serial ports on the host system.
pub fn list_available_ports() -> Vec<String> {
    match serialport::available_ports() {
        Ok(ports) => ports.into_iter().map(|p| p.port_name).collect(),
        Err(e) => {
            warn!("Could not enumerate serial ports: {:?}", e);
            Vec::new()
        }
    }
}

pub struct SerialReaderHandle {
    pub running: Arc<AtomicBool>,
    pub dropped_parser_chunks: Arc<AtomicU64>,
}

impl SerialReaderHandle {
    pub fn stop(&self) {
        self.running.store(false, Ordering::Relaxed);
    }
}

pub struct SerialReader;

impl SerialReader {
    /// Spawns the serial reader thread.
    /// Exclusively owns the serial port handle.
    /// Reads into a fixed 4096-byte stack buffer and non-blockingly dispatches to logger and parser.
    /// NEVER parses on the read path.
    pub fn spawn(
        config: SerialConfig,
        logger_handle: RawLoggerHandle,
        parser_tx: flume::Sender<RawChunk>,
    ) -> (SerialReaderHandle, std::thread::JoinHandle<()>) {
        let running = Arc::new(AtomicBool::new(true));
        let running_clone = Arc::clone(&running);
        let dropped_parser_chunks = Arc::new(AtomicU64::new(0));
        let dropped_parser_clone = Arc::clone(&dropped_parser_chunks);

        let thread_handle = std::thread::spawn(move || {
            let mut backoff = Duration::from_millis(config.initial_backoff_ms);
            let max_backoff = Duration::from_millis(config.max_backoff_ms);

            info!(
                "Starting Serial Reader task on port '{}' @ {} baud",
                config.port_name, config.baud_rate
            );

            while running_clone.load(Ordering::Relaxed) {
                let port_result = serialport::new(&config.port_name, config.baud_rate)
                    .timeout(Duration::from_millis(50))
                    .open();

                let mut port = match port_result {
                    Ok(p) => {
                        info!("Successfully connected to serial port '{}'", config.port_name);
                        backoff = Duration::from_millis(config.initial_backoff_ms);
                        p
                    }
                    Err(e) => {
                        warn!(
                            "Failed to open port '{}': {}. Reconnecting in {:?}...",
                            config.port_name, e, backoff
                        );
                        std::thread::sleep(backoff);
                        backoff = std::cmp::min(backoff * 2, max_backoff);
                        continue;
                    }
                };

                // Hot-path read loop
                Self::run_read_loop(
                    &mut port,
                    &running_clone,
                    &dropped_parser_clone,
                    &logger_handle,
                    &parser_tx,
                );

                // If exited read loop, backoff before reconnection attempt
                std::thread::sleep(backoff);
            }

            info!("Serial reader task shutting down.");
        });

        (
            SerialReaderHandle {
                running,
                dropped_parser_chunks,
            },
            thread_handle,
        )
    }

    /// Spawns the serial reader task with an arbitrary reader implementation (e.g. mock or virtual TTY pair).
    pub fn spawn_with_reader<R: std::io::Read + Send + 'static>(
        mut reader: R,
        logger_handle: RawLoggerHandle,
        parser_tx: flume::Sender<RawChunk>,
    ) -> (SerialReaderHandle, std::thread::JoinHandle<()>) {
        let running = Arc::new(AtomicBool::new(true));
        let running_clone = Arc::clone(&running);
        let dropped_parser_chunks = Arc::new(AtomicU64::new(0));
        let dropped_parser_clone = Arc::clone(&dropped_parser_chunks);

        let thread_handle = std::thread::spawn(move || {
            Self::run_read_loop(
                &mut reader,
                &running_clone,
                &dropped_parser_clone,
                &logger_handle,
                &parser_tx,
            );
            info!("Serial reader reader-task shutting down.");
        });

        (
            SerialReaderHandle {
                running,
                dropped_parser_chunks,
            },
            thread_handle,
        )
    }

    /// Hot-path read loop: reads into fixed 4096-byte stack buffer and non-blockingly dispatches to logger and parser.
    fn run_read_loop<R: std::io::Read>(
        reader: &mut R,
        running: &Arc<AtomicBool>,
        dropped_parser: &Arc<AtomicU64>,
        logger_handle: &RawLoggerHandle,
        parser_tx: &flume::Sender<RawChunk>,
    ) {
        let mut read_buf = [0u8; 4096];

        while running.load(Ordering::Relaxed) {
            match reader.read(&mut read_buf) {
                Ok(n) if n > 0 => {
                    let chunk_bytes = Bytes::copy_from_slice(&read_buf[..n]);
                    let chunk = RawChunk::new(chunk_bytes);

                    // 1. Dispatch to Raw Logger (never stalls reader, logs loud error & increments metrics on overrun)
                    logger_handle.log_chunk(chunk.clone());

                    // 2. Dispatch to Streaming Parser (never stalls reader)
                    if let Err(flume::TrySendError::Full(_)) = parser_tx.try_send(chunk) {
                        dropped_parser.fetch_add(1, Ordering::Relaxed);
                        warn!(
                            "PARSER OVERRUN: Parser queue full! Dropped chunk. Total dropped: {}",
                            dropped_parser.load(Ordering::Relaxed)
                        );
                    }
                }
                Ok(_) => {
                    // 0 bytes read, brief sleep to yield CPU if non-blocking
                    std::thread::sleep(Duration::from_millis(2));
                }
                Err(ref e) if e.kind() == ErrorKind::TimedOut => {
                    continue;
                }
                Err(ref e) if e.kind() == ErrorKind::Interrupted => {
                    continue;
                }
                Err(e) => {
                    error!("Serial read error: {:?}. Disconnecting...", e);
                    break;
                }
            }
        }
    }
}
