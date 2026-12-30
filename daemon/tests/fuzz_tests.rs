use daemon::streaming_parser::StreamingParser;
use daemon::telemetry::StandardFlightTelemetry;
use rand::Rng;
use std::fs;
use std::path::PathBuf;

#[test]
fn test_fuzz_random_split_points() {
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let bin_data = fs::read(&bin_path).expect("Read flight_clean.bin");

    let expected_count = bin_data.len() / StandardFlightTelemetry::PACKET_SIZE;

    // Run 5 passes with different random chunk splits
    let mut rng = rand::thread_rng();

    for pass in 0..5 {
        let mut parser = StreamingParser::new();
        let mut offset = 0;
        let mut total_recovered = 0;

        while offset < bin_data.len() {
            // Split stream into tiny or irregular chunk sizes (1 to 35 bytes)
            let chunk_size = rng.gen_range(1..=35).min(bin_data.len() - offset);
            let chunk = &bin_data[offset..offset + chunk_size];
            offset += chunk_size;

            let frames = parser.feed(chunk, 100, 200);
            total_recovered += frames.len();
        }

        assert_eq!(
            total_recovered, expected_count,
            "Pass {}: Split stream failed to recover all {} frames, got {}",
            pass, expected_count, total_recovered
        );
    }
    println!("✓ Random split point fuzzing passed across all passes without frame loss.");
}

#[test]
fn test_fuzz_injected_garbage_recovery() {
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let bin_data = fs::read(&bin_path).expect("Read flight_clean.bin");

    let packet_size = StandardFlightTelemetry::PACKET_SIZE;
    let single_packet = &bin_data[..packet_size];

    let mut noisy_stream = Vec::new();
    let mut rng = rand::thread_rng();
    let total_injected_packets = 20;

    for _ in 0..total_injected_packets {
        // Inject 1 to 15 random garbage bytes
        let garbage_len = rng.gen_range(1..=15);
        let garbage: Vec<u8> = (0..garbage_len).map(|_| rng.gen_range(0..=255)).collect();
        noisy_stream.extend_from_slice(&garbage);

        // Prepend sync header + packet
        noisy_stream.push(StandardFlightTelemetry::SYNC_BYTE_1);
        noisy_stream.push(StandardFlightTelemetry::SYNC_BYTE_2);
        noisy_stream.extend_from_slice(single_packet);
    }

    let mut parser = StreamingParser::new();
    let frames = parser.feed(&noisy_stream, 1000, 2000);

    assert_eq!(
        frames.len(),
        total_injected_packets,
        "Expected to recover {} sync-framed packets amidst garbage, recovered {}",
        total_injected_packets,
        frames.len()
    );
    assert!(parser.counters.bytes_discarded > 0, "Parser must record discarded noise bytes");

    println!("✓ Injected garbage test passed: successfully parsed all frames and recorded {} discarded bytes.", parser.counters.bytes_discarded);
}

#[test]
fn test_fuzz_payload_sync_collision_immunity() {
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let bin_data = fs::read(&bin_path).expect("Read flight_clean.bin");

    let packet_size = StandardFlightTelemetry::PACKET_SIZE;
    let mut packet = bin_data[..packet_size].to_vec();

    // Intentionally inject [0xAA, 0x55] sync bytes inside the payload (e.g. at vel_x, offset 50..52)
    packet[50] = StandardFlightTelemetry::SYNC_BYTE_1;
    packet[51] = StandardFlightTelemetry::SYNC_BYTE_2;

    let mut stream = Vec::new();
    for _ in 0..10 {
        stream.extend_from_slice(&packet);
    }

    let mut parser = StreamingParser::new();
    let frames = parser.feed(&stream, 100, 200);

    assert_eq!(
        frames.len(),
        10,
        "Unframed packets containing 0xAA 0x55 in payload must not be falsely sliced"
    );
    assert_eq!(
        parser.counters.bytes_discarded, 0,
        "Zero bytes should be discarded on valid unframed packets with sync collision in payload"
    );
    println!("✓ Payload sync collision immunity verified: 10/10 packets parsed with 0 bytes discarded.");
}

