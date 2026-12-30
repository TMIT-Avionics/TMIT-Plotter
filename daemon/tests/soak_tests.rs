use daemon::fanout::{TelemetryFanout, TestSink};
use daemon::raw_logger::{RawChunk, RawLogger, RawLoggerConfig, SessionReader};
use daemon::streaming_parser::StreamingParser;
use daemon::telemetry::StandardFlightTelemetry;
use bytes::Bytes;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::time::Instant;

#[test]
fn test_soak_30min_equivalent_2x_rate() {
    let temp_dir = std::env::temp_dir().join("tmit_soak_test");
    let _ = fs::remove_dir_all(&temp_dir);
    fs::create_dir_all(&temp_dir).expect("Create temp dir");

    // Load clean flight packet template
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let clean_data = fs::read(&bin_path).expect("Read flight_clean.bin");
    let template_packet = &clean_data[..StandardFlightTelemetry::PACKET_SIZE];

    let schema_bytes = b"StandardFlightTelemetrySoak";
    let logger_config = RawLoggerConfig {
        session_dir: temp_dir.clone(),
        flush_interval_ms: 50,
        flush_byte_threshold: 4096,
        fsync_interval_ms: 1000,
        channel_capacity: 4096,
    };

    let (logger, logger_thread) = RawLogger::start(logger_config, schema_bytes).expect("Start logger");

    let fanout = TelemetryFanout::new(2048);
    let mut sink = TestSink::new(&fanout);

    let mut parser = StreamingParser::new();

    // 30 minutes @ 2x rate (10 Hz) = 18,000 packets total
    let total_packets = 18_000usize;
    println!("Starting 30-minute soak test equivalent ({} packets @ 2x rate)...", total_packets);

    let start_time = Instant::now();

    for i in 0..total_packets {
        let mut packet_buf = template_packet.to_vec();
        // Update timestamp monotonically (every 100 ms)
        let t_ms = (i as u32) * 100;
        packet_buf[0..4].copy_from_slice(&t_ms.to_le_bytes());

        let chunk_data = Bytes::from(packet_buf);
        let raw_chunk = RawChunk::new(chunk_data.clone());

        // 1. Send to raw logger
        let logged = logger.log_chunk(raw_chunk);
        assert!(logged, "Logger must never drop packets during soak run");

        // 2. Send to streaming parser
        let frames = parser.feed(&chunk_data, (i as u64) * 100_000_000, 1_700_000_000);
        for frame in frames {
            fanout.publish(frame);
        }

        // Poll fanout sink periodically
        if i % 100 == 0 {
            sink.poll_available();
        }
    }

    sink.poll_available();

    let duration = start_time.elapsed();
    println!("Processed {} packets in {:.2?}", total_packets, duration);

    // Verify raw logger metrics
    assert_eq!(
        logger.metrics.dropped_chunks.load(Ordering::Relaxed),
        0,
        "Zero chunks must be dropped during soak"
    );
    assert_eq!(
        logger.metrics.dropped_bytes.load(Ordering::Relaxed),
        0,
        "Zero bytes must be dropped during soak"
    );

    // Verify streaming parser metrics
    assert_eq!(
        parser.counters.packets_ok,
        total_packets as u64,
        "All {} packets must be successfully parsed",
        total_packets
    );
    assert_eq!(
        parser.counters.bytes_discarded, 0,
        "Zero bytes should be discarded in clean stream"
    );

    // Verify sink received all packets
    assert_eq!(
        sink.collected.len(),
        total_packets,
        "Test sink must receive all {} frames",
        total_packets
    );

    // Gracefully shut down logger
    drop(logger);
    let _ = logger_thread.join();

    // Verify session file integrity on disk
    let session_file = fs::read_dir(&temp_dir)
        .expect("Read dir")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .find(|p| p.extension().map_or(false, |ext| ext == "bin"))
        .expect("Session file exists");

    let (header, records) = SessionReader::read_file(&session_file).expect("Read session file");
    assert_eq!(header.version, 1);
    assert_eq!(
        records.len(),
        total_packets,
        "All {} records must be persisted to disk",
        total_packets
    );

    println!(
        "✓ 30-minute equivalent soak test completed: {}/{} packets persisted to disk and parsed with 0 dropped bytes.",
        records.len(),
        total_packets
    );

    let _ = fs::remove_dir_all(&temp_dir);
}
