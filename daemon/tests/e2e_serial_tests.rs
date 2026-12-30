use daemon::raw_logger::{RawLogger, RawLoggerConfig, SessionReader};
use daemon::serial_reader::SerialReader;
use daemon::telemetry::StandardFlightTelemetry;
use std::io::Write;
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::thread;
use std::time::Duration;

#[test]
fn test_e2e_serial_ingestion_to_disk() {
    let (mut tx_stream, rx_stream) = UnixStream::pair().expect("Create socket pair for mock serial stream");

    let temp_dir = std::env::temp_dir().join("tmit_e2e_serial_test");
    let _ = std::fs::remove_dir_all(&temp_dir);
    std::fs::create_dir_all(&temp_dir).expect("Create temp dir");

    let schema_bytes = b"StandardFlightTelemetryE2E";
    let logger_config = RawLoggerConfig {
        session_dir: temp_dir.clone(),
        flush_interval_ms: 20,
        flush_byte_threshold: 1024,
        fsync_interval_ms: 100,
        channel_capacity: 1024,
    };

    let (logger_handle, logger_thread) = RawLogger::start(logger_config, schema_bytes).expect("Start raw logger");
    let session_path = logger_handle.session_path().to_path_buf();

    let (parser_tx, _parser_rx) = flume::bounded(1024);

    // Spawn SerialReader reading directly from the stream
    let (reader_handle, reader_thread) = SerialReader::spawn_with_reader(rx_stream, logger_handle, parser_tx);

    // Read template packet from Stage 0 fixture
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let clean_data = std::fs::read(&bin_path).expect("Read flight_clean.bin");
    let template_packet = &clean_data[..StandardFlightTelemetry::PACKET_SIZE];

    let total_packets = 1000;
    println!("Streaming {} packets through simulated hardware serial link...", total_packets);

    for i in 0..total_packets {
        let mut pkt = template_packet.to_vec();
        pkt[0..4].copy_from_slice(&(i as u32).to_le_bytes());
        tx_stream.write_all(&pkt).expect("Write to serial link");
        if i % 100 == 0 {
            tx_stream.flush().expect("Flush serial link");
            thread::sleep(Duration::from_millis(1));
        }
    }
    tx_stream.flush().expect("Final flush");
    tx_stream.shutdown(Shutdown::Write).expect("Shutdown tx");

    // Wait for reader and logger to finish ingesting and flushing
    thread::sleep(Duration::from_millis(200));

    // Stop serial reader & wait for threads
    reader_handle.stop();
    let _ = reader_thread.join();
    let _ = logger_thread.join();

    // Verify session file exists and contains all ingested records
    assert!(session_path.exists(), "Session file must exist");
    let (header, records) = SessionReader::read_file(&session_path).expect("Read session file");

    assert_eq!(header.version, 1);
    assert!(!records.is_empty(), "Must have logged records");

    // Calculate total bytes received across chunks
    let total_bytes_logged: usize = records.iter().map(|r| r.data.len()).sum();
    let expected_bytes = total_packets * StandardFlightTelemetry::PACKET_SIZE;

    assert_eq!(
        total_bytes_logged, expected_bytes,
        "All {} serial bytes must reach disk in raw session file! Got {}",
        expected_bytes, total_bytes_logged
    );

    let _ = std::fs::remove_dir_all(&temp_dir);
    println!(
        "✓ End-to-end serial ingestion to disk verified: {} bytes ({} packets) successfully logged to disk.",
        total_bytes_logged, total_packets
    );
}
