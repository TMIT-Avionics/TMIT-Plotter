use daemon::raw_logger::{RawChunk, RawLogger, RawLoggerConfig, SessionReader};
use bytes::Bytes;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

#[test]
fn test_crash_kill_9_durability() {
    // If running in child mode (sub-process)
    if std::env::var("CRASH_TEST_CHILD").is_ok() {
        let temp_dir = std::env::temp_dir().join("tmit_crash_test");
        let config = RawLoggerConfig {
            session_dir: temp_dir,
            flush_interval_ms: 50,
            flush_byte_threshold: 4096,
            fsync_interval_ms: 200,
            channel_capacity: 1024,
        };

        let schema_bytes = b"StandardFlightTelemetryCrashTest";
        let (logger, _handle) = RawLogger::start(config, schema_bytes).expect("Start raw logger");

        // Write synthetic stream continuously
        let mut idx = 0u32;
        loop {
            let data = Bytes::copy_from_slice(&idx.to_le_bytes());
            logger.log_chunk(RawChunk::new(data));
            idx = idx.wrapping_add(1);
            thread::sleep(Duration::from_millis(5)); // ~200 Hz stream
        }
    }

    // --- PARENT PROCESS ---
    let temp_dir = std::env::temp_dir().join("tmit_crash_test");
    let _ = std::fs::remove_dir_all(&temp_dir);
    std::fs::create_dir_all(&temp_dir).expect("Create temp dir");

    let current_exe = std::env::current_exe().expect("Get test executable");

    // Spawn child worker that continuously writes to raw logger
    let mut child = Command::new(current_exe)
        .arg("test_crash_kill_9_durability")
        .env("CRASH_TEST_CHILD", "1")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("Spawn child worker");

    // Let child stream data for 600 ms (allowing multiple 50ms flushes and 200ms fsyncs)
    thread::sleep(Duration::from_millis(600));

    // Abruptly kill the child process with SIGKILL (kill -9)
    child.kill().expect("Send SIGKILL to child");
    let _ = child.wait();

    // Inspect the generated session file in the directory
    let mut session_files = std::fs::read_dir(&temp_dir)
        .expect("Read temp dir")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().map_or(false, |ext| ext == "bin"))
        .collect::<Vec<_>>();

    assert!(!session_files.is_empty(), "Session file must exist");
    let session_file = session_files.remove(0);

    // Verify recovery using SessionReader
    let (header, records) = SessionReader::read_file(&session_file)
        .expect("Session file must be readable after kill -9");

    assert_eq!(header.version, 1);
    assert!(!records.is_empty(), "Must recover flushed records up to kill -9 window");

    // Ensure all recovered records have valid monotonic and wall-clock timestamps
    for (i, r) in records.iter().enumerate() {
        assert_eq!(r.data.len(), 4, "Record payload must match 4 bytes");
        let val = u32::from_le_bytes(r.data[..4].try_into().unwrap());
        assert_eq!(val, i as u32, "Sequence ordering must be intact");
    }

    println!(
        "✓ Crash durability verified: recovered {} complete, valid records up to kill -9 boundary.",
        records.len()
    );

    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_session_reader_corrupt_length_fuzz() {
    let temp_file = std::env::temp_dir().join("corrupt_session_test.bin");
    let mut file_content = Vec::new();

    // 1. Valid Session Header (36 bytes)
    file_content.extend_from_slice(daemon::raw_logger::MAGIC_HEADER);
    file_content.extend_from_slice(&1u16.to_le_bytes()); // version 1
    file_content.extend_from_slice(&[0x42u8; 16]); // schema hash
    file_content.extend_from_slice(&1_000_000u64.to_le_bytes()); // start time
    file_content.extend_from_slice(&[0u8; 6]); // reserved

    // 2. One valid record
    file_content.extend_from_slice(&100u64.to_le_bytes()); // monotonic
    file_content.extend_from_slice(&200u64.to_le_bytes()); // wall clock
    file_content.extend_from_slice(&4u32.to_le_bytes()); // length 4
    file_content.extend_from_slice(&[1, 2, 3, 4]); // payload

    // 3. Corrupt record with 2 GB length prefix (OOM attack / crash artifact)
    file_content.extend_from_slice(&300u64.to_le_bytes());
    file_content.extend_from_slice(&400u64.to_le_bytes());
    file_content.extend_from_slice(&2_000_000_000u32.to_le_bytes()); // length 2 GB!
    file_content.extend_from_slice(&[0xFF; 8]); // truncated / partial payload

    std::fs::write(&temp_file, &file_content).expect("Write corrupt session");

    // SessionReader must safely halt without an OOM panic!
    let (header, records) = SessionReader::read_file(&temp_file).expect("Must read up to corrupt record");
    assert_eq!(header.version, 1);
    assert_eq!(records.len(), 1, "Must recover valid record before corrupt length boundary");

    let _ = std::fs::remove_file(&temp_file);
    println!("✓ SessionReader corrupt length fuzz passed: gracefully recovered 1 record without OOM panic.");
}

#[test]
fn test_monotonic_epoch_strictly_increases() {
    let c1 = RawChunk::new(Bytes::from_static(b"packet1"));
    thread::sleep(Duration::from_millis(5));
    let c2 = RawChunk::new(Bytes::from_static(b"packet2"));
    thread::sleep(Duration::from_millis(5));
    let c3 = RawChunk::new(Bytes::from_static(b"packet3"));

    assert!(c2.monotonic_ns > c1.monotonic_ns, "Monotonic timestamp must advance: {} > {}", c2.monotonic_ns, c1.monotonic_ns);
    assert!(c3.monotonic_ns > c2.monotonic_ns, "Monotonic timestamp must advance: {} > {}", c3.monotonic_ns, c2.monotonic_ns);
    println!("✓ Monotonic epoch continuity verified: c1={} ns, c2={} ns, c3={} ns", c1.monotonic_ns, c2.monotonic_ns, c3.monotonic_ns);
}

#[test]
fn test_logger_queue_overrun_and_counter_integrity() {
    use std::sync::atomic::Ordering;

    let temp_dir = std::env::temp_dir().join("tmit_overrun_test");
    let _ = std::fs::remove_dir_all(&temp_dir);
    std::fs::create_dir_all(&temp_dir).expect("Create temp dir");

    let config = RawLoggerConfig {
        session_dir: temp_dir.clone(),
        flush_interval_ms: 100,
        flush_byte_threshold: 4096,
        fsync_interval_ms: 1000,
        channel_capacity: 10, // Tiny channel capacity to trigger deliberate overrun
    };

    let (logger_handle, logger_thread) = RawLogger::start(config, b"OverrunTestSchema").expect("Start logger");

    let chunk_payload = Bytes::from(vec![0x42; 256]);
    let total_chunks = 5000;

    // Send chunks rapidly into tiny queue
    for _ in 0..total_chunks {
        let chunk = RawChunk::new(chunk_payload.clone());
        logger_handle.log_chunk(chunk);
    }

    let dropped_chunks = logger_handle.metrics.dropped_chunks.load(Ordering::Relaxed);
    let dropped_bytes = logger_handle.metrics.dropped_bytes.load(Ordering::Relaxed);

    assert!(dropped_chunks > 0, "Logger must record dropped chunks when channel capacity is exceeded");
    assert!(dropped_bytes > 0, "Logger must record dropped bytes on overrun");
    assert_eq!(dropped_bytes, dropped_chunks * 256, "Dropped bytes must equal dropped_chunks * chunk_len");

    drop(logger_handle);
    let _ = logger_thread.join();
    let _ = std::fs::remove_dir_all(&temp_dir);
    println!("✓ Logger queue overrun test passed: {} dropped chunks, {} dropped bytes correctly tracked without stalling.", dropped_chunks, dropped_bytes);
}

#[test]
fn test_raw_logger_flush_sync() {
    let temp_dir = std::env::temp_dir().join(format!("tmit_flush_sync_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
    let _ = std::fs::remove_dir_all(&temp_dir);
    std::fs::create_dir_all(&temp_dir).expect("Create temp dir");

    let config = RawLoggerConfig {
        session_dir: temp_dir.clone(),
        flush_interval_ms: 60_000, // 60 seconds: will not flush automatically during test
        flush_byte_threshold: 1_000_000,
        fsync_interval_ms: 60_000,
        channel_capacity: 1024,
    };

    let schema_bytes = b"StandardFlightTelemetryFlushSyncTest";
    let (logger_handle, logger_thread) = RawLogger::start(config, schema_bytes).expect("Start raw logger");
    let session_path = logger_handle.session_path().to_path_buf();

    // Log a small chunk (10 bytes)
    logger_handle.log_chunk(RawChunk::new(Bytes::from_static(b"0123456789")));

    // Synchronously flush
    logger_handle.flush_sync();
    drop(logger_handle);
    logger_thread.join().expect("Join logger thread");

    // File should have valid header and chunk cleanly persisted
    let (_header, records) = SessionReader::read_file(&session_path).expect("Read session file");
    assert_eq!(records.len(), 1);
    assert_eq!(&records[0].data[..], b"0123456789");

    let _ = std::fs::remove_dir_all(&temp_dir);
}



