use daemon::streaming_parser::StreamingParser;
use std::fs;
use std::path::PathBuf;

fn test_fixture_parity(fixture_name: &str) {
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join(format!("{}.bin", fixture_name));
    let oracle_path = fixture_dir.join(format!("{}_oracle.jsonl", fixture_name));

    let bin_data = fs::read(&bin_path).unwrap_or_else(|_| panic!("Failed to read {}.bin", fixture_name));
    let oracle_content = fs::read_to_string(&oracle_path).unwrap_or_else(|_| panic!("Failed to read {}_oracle.jsonl", fixture_name));
    let oracle_lines: Vec<&str> = oracle_content.lines().collect();

    let mut parser = StreamingParser::new();
    // Feed through streaming parser
    let frames = parser.feed(&bin_data, 1_000_000, 2_000_000);

    assert_eq!(
        frames.len(),
        oracle_lines.len(),
        "Frame count mismatch for {}: got {}, expected {}",
        fixture_name,
        frames.len(),
        oracle_lines.len()
    );

    for (i, frame) in frames.iter().enumerate() {
        let oracle: serde_json::Value =
            serde_json::from_str(oracle_lines[i]).expect("Parse oracle JSON");

        let p = &frame.telemetry;
        assert_eq!(p.timestamp, oracle["timestamp"].as_u64().unwrap() as u32, "Timestamp mismatch at #{}", i);
        assert_eq!(p.bitmask, oracle["bitmask"].as_u64().unwrap() as u8, "Bitmask mismatch at #{}", i);
        assert!((p.pressure - oracle["pressure"].as_f64().unwrap() as f32).abs() < 1e-2, "Pressure mismatch at #{}", i);
        assert!((p.temperature - oracle["temperature"].as_f64().unwrap() as f32).abs() < 1e-2, "Temp mismatch at #{}", i);
        assert_eq!(p.gps_lat, oracle["gps_lat"].as_i64().unwrap() as i32, "gps_lat mismatch at #{}", i);
        assert_eq!(p.gps_lon, oracle["gps_lon"].as_i64().unwrap() as i32, "gps_lon mismatch at #{}", i);
        assert_eq!(p.gps_fix, oracle["gps_fix"].as_u64().unwrap() as u8, "gps_fix mismatch at #{}", i);
        assert!((p.lat - oracle["lat"].as_f64().unwrap()).abs() < 1e-6, "lat mismatch at #{}", i);
        assert!((p.lon - oracle["lon"].as_f64().unwrap()).abs() < 1e-6, "lon mismatch at #{}", i);
        assert!((p.time_s - oracle["time_s"].as_f64().unwrap()).abs() < 1e-6, "time_s mismatch at #{}", i);
    }

    println!("✓ Parity verified for {}: {} frames matched 100% against oracle.", fixture_name, frames.len());
}

#[test]
fn test_all_fixtures_parity() {
    let fixtures = [
        "flight_clean",
        "flight_packet_loss",
        "flight_out_of_order",
        "flight_stuck_sensors",
        "flight_extreme_dynamics",
        "flight_pad_idle",
        "flight_post_landing",
    ];

    for f in fixtures {
        test_fixture_parity(f);
    }
}
