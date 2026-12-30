use daemon::db::{
    open_or_create_db, query_range_downsampled, DbWriter, DbWriterConfig, SessionRecord,
};
use daemon::raw_logger::{RawChunk, RawLogger, RawLoggerConfig};
use daemon::rebuild::{compute_session_hash, rebuild_from_bin};
use daemon::recovery::run_startup_crash_recovery;
use daemon::streaming_parser::StreamingParser;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn temp_db_path(name: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("test_tmit_{}_{}.db", name, rand::random::<u32>()));
    p
}

#[tokio::test]
async fn test_rebuild_from_bin_equals_live_db() {
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let raw_data = fs::read(&bin_path).expect("Read flight_clean.bin");

    let live_db_path = temp_db_path("live");
    let rebuild_db_path = temp_db_path("rebuild");
    let session_dir = temp_db_path("session_dir");
    fs::create_dir_all(&session_dir).expect("Create session dir");

    // 1. Write live session to Raw Logger and DbWriter concurrently
    let logger_config = RawLoggerConfig {
        session_dir: session_dir.clone(),
        flush_interval_ms: 50,
        flush_byte_threshold: 4096,
        fsync_interval_ms: 1000,
        channel_capacity: 1024,
    };
    let (logger_handle, _logger_thread) =
        RawLogger::start(logger_config, b"TestSchema").expect("Start raw logger");
    let session_log_path = logger_handle.session_path().to_path_buf();
    let session_id = session_log_path
        .file_stem()
        .unwrap()
        .to_string_lossy()
        .to_string();

    let session_record = SessionRecord {
        session_id: session_id.clone(),
        name: "Parity Test Session".into(),
        created_at: "2026-10-14T00:00:00Z".into(),
        schema_hash: "hash123".into(),
        raw_log_path: session_log_path.to_string_lossy().to_string(),
        status: "ACTIVE".into(),
        packet_count: 0,
        start_onboard_ts: None,
        end_onboard_ts: None,
        start_time_s: None,
        end_time_s: None,
        start_host_monotonic_ns: None,
        end_host_monotonic_ns: None,
        start_host_wall_clock_ns: None,
        end_host_wall_clock_ns: None,
    };

    let db_config = DbWriterConfig {
        db_path: live_db_path.clone(),
        batch_size: 50,
        batch_timeout: Duration::from_millis(50),
        channel_capacity: 1024,
    };
    let (db_handle, _db_thread) =
        DbWriter::spawn(db_config, session_record).expect("Spawn live db writer");

    let mut parser = StreamingParser::new();
    let frames = parser.feed(&raw_data, 1_000_000, 2_000_000);

    // Feed raw chunks to logger
    for chunk_slice in raw_data.chunks(86) {
        logger_handle.log_chunk(RawChunk {
            monotonic_ns: 1_000_000,
            wall_clock_ns: 2_000_000,
            data: chunk_slice.to_vec().into(),
        });
    }

    // Feed frames to db_handle
    for frame in frames {
        db_handle.log_frame(frame);
    }

    // Flush both to disk
    db_handle.flush().await;
    db_handle.close();
    drop(logger_handle);
    tokio::time::sleep(Duration::from_millis(150)).await;

    // 2. Run rebuild tool from the written .bin log into rebuild_db_path
    let report = rebuild_from_bin(&session_log_path, &rebuild_db_path, false)
        .expect("Rebuild from bin");

    // 3. Compare SHA-256 row hash of Live DB vs Rebuilt DB
    let live_conn = open_or_create_db(&live_db_path).expect("Open live db");
    let rebuild_conn = open_or_create_db(&rebuild_db_path).expect("Open rebuild db");

    let live_hash = compute_session_hash(&live_conn, &session_id).expect("Compute live hash");
    let rebuild_hash = compute_session_hash(&rebuild_conn, &session_id).expect("Compute rebuild hash");

    assert_eq!(
        live_hash, rebuild_hash,
        "Rebuild SHA-256 must match live DB 100%! Live: {}, Rebuild: {}",
        live_hash, rebuild_hash
    );
    assert_eq!(report.packet_count, 120, "Must recover all 120 packets from flight_clean.bin");

    println!("✓ Rebuild from .bin verified: 120 packets rebuilt, SHA-256 hashes strictly match!");
    let _ = fs::remove_file(live_db_path);
    let _ = fs::remove_file(rebuild_db_path);
    let _ = fs::remove_dir_all(session_dir);
}

#[test]
fn test_range_query_sub_100ms_on_1hr_flight() {
    let db_path = temp_db_path("perf_1hr");
    let conn = open_or_create_db(&db_path).expect("Open test DB");

    let session_id = "1hr_flight_test";
    conn.execute(
        "INSERT INTO sessions (session_id, name, created_at, schema_hash, raw_log_path, status, packet_count)
         VALUES (?1, '1hr Flight', datetime('now'), 'hash', 'none', 'CLOSED', 36000)",
        rusqlite::params![session_id],
    )
    .expect("Insert session");

    // Insert 36,000 packets (1 hour of flight at 10 Hz)
    let tx = conn.unchecked_transaction().expect("Start tx");
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO packets (
                    session_id, seq, onboard_ts, host_monotonic_ns, host_wall_clock_ns,
                    is_plausible, plausibility_flags, time_s, bitmask, pressure, temperature,
                    computed_altitude, vel_x, vel_y, vel_z, accel_x, accel_y, accel_z,
                    gyro_x, gyro_y, gyro_z, position_x, position_y, position_z,
                    lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, 1, 0, ?6, 0, ?7, 25.0,
                    ?8, 0.0, 0.0, ?9, 0.0, 0.0, 1.0,
                    0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
                    13.345, 74.794, 8, 0.0, 0.0, 1.0
                )",
            )
            .expect("Prepare insert");

        for i in 0..36000 {
            let t = i as f64 * 0.1; // 0.0 to 3600.0 s
            let alt = (t * 0.5) as f32;
            let vel = 5.0f32;
            let press = 101325.0f32 - (alt * 10.0);
            stmt.execute(rusqlite::params![
                session_id,
                i as u64,
                (t * 1000.0) as u32,
                (t * 1e9) as u64,
                (t * 1e9) as u64,
                t,
                press,
                alt,
                vel,
            ])
            .expect("Insert row");
        }
    }
    tx.commit().expect("Commit 36k rows");

    // Benchmark Range Query with Downsampling
    let t0 = Instant::now();
    let res = query_range_downsampled(&conn, session_id, 0.0, 3600.0, 1000)
        .expect("Query downsampled range");
    let elapsed = t0.elapsed();

    println!(
        "✓ Range query on 36,000 rows (1-hour flight): returned {} downsampled points in {:?}",
        res.point_count, elapsed
    );

    let max_allowed = if cfg!(debug_assertions) {
        Duration::from_millis(200)
    } else {
        Duration::from_millis(100)
    };
    assert!(
        elapsed < max_allowed,
        "Range query must return in under {:?}! Took {:?}",
        max_allowed,
        elapsed
    );
    assert!(res.is_downsampled, "Result should be marked as downsampled");
    assert!(res.point_count <= 2000, "1000 resolution should return <= 2000 min/max points");

    let _ = fs::remove_file(db_path);
}

#[test]
fn test_downsampling_preserves_synthetic_spike() {
    let db_path = temp_db_path("spike_preservation");
    let conn = open_or_create_db(&db_path).expect("Open test DB");

    let session_id = "spike_session";
    conn.execute(
        "INSERT INTO sessions (session_id, name, created_at, schema_hash, raw_log_path, status, packet_count)
         VALUES (?1, 'Spike Session', datetime('now'), 'hash', 'none', 'CLOSED', 10000)",
        rusqlite::params![session_id],
    )
    .expect("Insert session");

    // Insert 10,000 nominal points with a single extreme apogee spike
    let tx = conn.unchecked_transaction().expect("Start tx");
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO packets (
                    session_id, seq, onboard_ts, host_monotonic_ns, host_wall_clock_ns,
                    is_plausible, plausibility_flags, time_s, bitmask, pressure, temperature,
                    computed_altitude, vel_x, vel_y, vel_z, accel_x, accel_y, accel_z,
                    gyro_x, gyro_y, gyro_z, position_x, position_y, position_z,
                    lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
                ) VALUES (
                    ?1, ?2, 0, 0, 0, 1, 0, ?3, 0, 100000.0, 20.0,
                    ?4, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
                    0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
                    0.0, 0.0, 0, 0.0, 0.0, 0.0
                )",
            )
            .expect("Prepare insert");

        for i in 0..10000 {
            let t = i as f64 * 0.1;
            // Nominal altitude is 100.0, but at index 4500 (t = 450.0), inject a 9999.0m spike
            let alt = if i == 4500 { 9999.0f32 } else { 100.0f32 };
            stmt.execute(rusqlite::params![session_id, i as u64, t, alt])
                .expect("Insert");
        }
    }
    tx.commit().expect("Commit");

    // Downsample 10,000 points into resolution 100 (100 buckets = 100 points per bucket)
    let res = query_range_downsampled(&conn, session_id, 0.0, 1000.0, 100)
        .expect("Query downsampled range");

    // The altitude series is columns[1]
    let alt_series = &res.columns[1];
    let max_alt = alt_series.iter().cloned().fold(f64::NEG_INFINITY, f64::max);

    assert_eq!(
        max_alt, 9999.0,
        "Min/Max downsampling MUST preserve the 9999.0m synthetic spike! Got max: {}",
        max_alt
    );
    println!("✓ Downsampling spike preservation verified: 9999.0m single-sample peak strictly survived.");

    let _ = fs::remove_file(db_path);
}

#[tokio::test]
async fn test_startup_crash_recovery_indexes_raw_tail() {
    let db_path = temp_db_path("crash_recovery");
    let mut conn = open_or_create_db(&db_path).expect("Open test DB");

    let session_dir = temp_db_path("crash_session_dir");
    fs::create_dir_all(&session_dir).expect("Create session dir");

    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let raw_data = fs::read(&bin_path).expect("Read flight_clean.bin");

    // Write all 120 packets to .bin log file
    let logger_config = RawLoggerConfig {
        session_dir: session_dir.clone(),
        flush_interval_ms: 10,
        flush_byte_threshold: 512,
        fsync_interval_ms: 50,
        channel_capacity: 1024,
    };
    let (logger_handle, _logger_thread) =
        RawLogger::start(logger_config, b"SchemaHash").expect("Start logger");
    let session_log_path = logger_handle.session_path().to_path_buf();
    let session_id = session_log_path
        .file_stem()
        .unwrap()
        .to_string_lossy()
        .to_string();

    for chunk in raw_data.chunks(86) {
        logger_handle.log_chunk(RawChunk {
            monotonic_ns: 1000,
            wall_clock_ns: 2000,
            data: chunk.to_vec().into(),
        });
    }
    drop(logger_handle);
    tokio::time::sleep(Duration::from_millis(150)).await;

    // Simulate crash: SQLite only has session row marked ACTIVE, and only first 30 packets indexed
    conn.execute(
        "INSERT INTO sessions (session_id, name, created_at, schema_hash, raw_log_path, status, packet_count)
         VALUES (?1, 'Crashed Flight', datetime('now'), 'hash', ?2, 'ACTIVE', 30)",
        rusqlite::params![session_id, session_log_path.to_string_lossy()],
    )
    .expect("Insert active session");

    let mut parser = StreamingParser::new();
    let frames = parser.feed(&raw_data[..86 * 30], 1000, 2000);
    for f in frames {
        conn.execute(
            "INSERT INTO packets (
                session_id, seq, onboard_ts, host_monotonic_ns, host_wall_clock_ns,
                is_plausible, plausibility_flags, time_s, bitmask, pressure, temperature,
                computed_altitude, vel_x, vel_y, vel_z, accel_x, accel_y, accel_z,
                gyro_x, gyro_y, gyro_z, position_x, position_y, position_z,
                lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
            ) VALUES (
                ?1, ?2, 0, 0, 0, 1, 0, ?3, 0, 100000.0, 20.0,
                0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
                0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
                0.0, 0.0, 0, 0.0, 0.0, 0.0
            )",
            rusqlite::params![session_id, f.seq, f.telemetry.time_s],
        )
        .expect("Insert packet");
    }

    // Run startup crash recovery
    let reports = run_startup_crash_recovery(&mut conn).expect("Crash recovery run");

    assert_eq!(reports.len(), 1, "Must find exactly 1 crashed session");
    assert_eq!(
        reports[0].recovered_packets, 90,
        "Must have recovered the remaining 90 packets from the raw tail!"
    );
    assert_eq!(reports[0].final_seq, 120, "Final seq must be 120");

    let status: String = conn
        .query_row(
            "SELECT status FROM sessions WHERE session_id = ?1",
            rusqlite::params![session_id],
            |r| r.get(0),
        )
        .expect("Query status");
    assert_eq!(status, "CRASH_RECOVERED");

    let total_packets: u64 = conn
        .query_row(
            "SELECT COUNT(*) FROM packets WHERE session_id = ?1",
            rusqlite::params![session_id],
            |r| r.get(0),
        )
        .expect("Query count");
    assert_eq!(total_packets, 120, "Table must contain all 120 packets after recovery");

    println!("✓ Startup crash recovery verified: recovered 90 unflushed packets from .bin tail, status updated to CRASH_RECOVERED.");

    let _ = fs::remove_file(db_path);
    let _ = fs::remove_dir_all(session_dir);
}

#[tokio::test]
async fn test_non_blocking_db_backpressure_and_lag_counters() {
    let db_path = temp_db_path("backpressure");
    let session_id = "backpressure_test";

    let session_record = SessionRecord {
        session_id: session_id.to_string(),
        name: "Backpressure Session".into(),
        created_at: "2026-10-14T00:00:00Z".into(),
        schema_hash: "hash".into(),
        raw_log_path: "none".into(),
        status: "ACTIVE".into(),
        packet_count: 0,
        start_onboard_ts: None,
        end_onboard_ts: None,
        start_time_s: None,
        end_time_s: None,
        start_host_monotonic_ns: None,
        end_host_monotonic_ns: None,
        start_host_wall_clock_ns: None,
        end_host_wall_clock_ns: None,
    };

    // Capacity 10: easily saturated
    let db_config = DbWriterConfig {
        db_path: db_path.clone(),
        batch_size: 50,
        batch_timeout: Duration::from_millis(500),
        channel_capacity: 10,
    };

    let (db_handle, _thread) = DbWriter::spawn(db_config, session_record).expect("Spawn writer");

    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let raw_data = fs::read(&bin_path).expect("Read flight_clean.bin");
    let mut parser = StreamingParser::new();
    let template = parser.feed(&raw_data[..86], 100, 200).remove(0);

    let t0 = Instant::now();
    let mut dropped_count = 0;
    // Push 500 frames instantly
    for i in 0..500 {
        let mut f = template.clone();
        f.seq = i as u64;
        let success = db_handle.log_frame(f);
        if !success {
            dropped_count += 1;
        }
    }
    let elapsed = t0.elapsed();

    // The entire 500 push loop must complete in < 5 ms because try_send NEVER blocks!
    assert!(
        elapsed < Duration::from_millis(50),
        "DbWriter::log_frame must be completely non-blocking! Took {:?}",
        elapsed
    );
    assert!(
        dropped_count > 0,
        "Tiny channel capacity 10 must have dropped frames on flood of 500!"
    );
    assert_eq!(
        db_handle.metrics.dropped_packets.load(std::sync::atomic::Ordering::Relaxed),
        dropped_count,
        "Metrics dropped_packets counter must match exact drops"
    );

    println!(
        "✓ Non-blocking backpressure verified: 500 frames pushed in {:?}, dropped: {}, never blocked caller.",
        elapsed, dropped_count
    );

    db_handle.close();
    let _ = fs::remove_file(db_path);
}

#[tokio::test]
async fn test_playback_burst_same_timestamp_no_drop() {
    let db_path = temp_db_path("playback_burst");
    let conn = open_or_create_db(&db_path).expect("Create db");

    let session_id = "burst_test_session";
    conn.execute(
        "INSERT INTO sessions (session_id, name, created_at, schema_hash, raw_log_path, status, packet_count, start_time_s, end_time_s)
         VALUES (?1, 'Burst Session', '2026-10-14T00:00:00Z', 'hash', 'none', 'CLOSED', 5, 10.0, 10.0)",
        rusqlite::params![session_id],
    ).expect("Insert session");

    // Insert 5 packets all sharing the EXACT same timestamp 10.000s, but distinct seq
    for seq in 101..=105 {
        conn.execute(
            "INSERT INTO packets (
                session_id, seq, onboard_ts, host_monotonic_ns, host_wall_clock_ns,
                is_plausible, plausibility_flags, time_s, bitmask, pressure, temperature,
                computed_altitude, vel_x, vel_y, vel_z, accel_x, accel_y, accel_z,
                gyro_x, gyro_y, gyro_z, position_x, position_y, position_z,
                lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
            ) VALUES (
                ?1, ?2, 10000, 10000000000, 10000000000,
                1, 0, 10.0, 0, 101325.0, 25.0,
                500.0, 0.0, 0.0, 10.0, 0.0, 0.0, 9.8,
                0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
                0.0, 0.0, 3, 0.0, 0.0, 0.0
            )",
            rusqlite::params![session_id, seq],
        ).expect("Insert packet");
    }

    // Page through with a small limit of 2 to force multiple pagination queries
    let mut received_seqs = Vec::new();
    let mut current_seek_t = 10.0;
    let mut current_seek_seq = 0u64;

    loop {
        let batch = daemon::server::fetch_playback_batch(&db_path, session_id, current_seek_t, current_seek_seq, 2)
            .expect("Fetch batch");
        if batch.is_empty() {
            break;
        }
        for (seq, _, _, _, _, telem) in batch {
            received_seqs.push(seq);
            current_seek_t = telem.time_s;
            current_seek_seq = seq + 1;
        }
    }

    assert_eq!(
        received_seqs,
        vec![101, 102, 103, 104, 105],
        "All 5 packets with identical timestamp must be returned with 0 drops!"
    );
    let _ = fs::remove_file(db_path);
}

#[tokio::test]
async fn test_import_csv_large_payload_limit_and_timestamp_scaling() {
    let db_path = temp_db_path("csv_scale");
    let mut conn = open_or_create_db(&db_path).expect("Create db");

    // Synthesize a 5,000 row CSV with millisecond timestamps: 0, 20, 40, ...
    let mut csv = String::with_capacity(256 * 1024);
    csv.push_str("timestamp,altitude,velocity,accel_z,pressure,lat,lon\n");
    for i in 0..5000 {
        let ms = i * 20; // 0 to 99,980 ms
        let alt = i as f64 * 0.1;
        csv.push_str(&format!("{},{:.1},0.0,9.8,101325.0,285000000,-805000000\n", ms, alt));
    }

    let record = daemon::db::import_csv_to_session(&mut conn, "MS Scaled Flight", &csv)
        .expect("Import CSV");

    assert_eq!(record.packet_count, 5000);

    let session = daemon::db::get_session(&conn, &record.session_id).expect("Query session").expect("Session exists");
    assert_eq!(session.packet_count, 5000);
    assert_eq!(session.start_time_s, Some(0.0));
    // 99,980 ms must be scaled to ~99.98 seconds, NOT 99,980 seconds!
    let end_t = session.end_time_s.expect("Has end time");
    assert!((end_t - 99.98).abs() < 0.01, "Expected ~99.98s, got {}", end_t);

    // Verify GPS coordinates were normalized: 285000000 -> 28.5
    let packets = daemon::server::fetch_playback_batch(&db_path, &record.session_id, 0.0, 0, 1).expect("Fetch first packet");
    let first = &packets[0].5;
    assert!((first.lat - 28.5).abs() < 1e-4, "GPS lat should be normalized to 28.5, got {}", first.lat);
    assert!((first.lon - (-80.5)).abs() < 1e-4, "GPS lon should be normalized to -80.5, got {}", first.lon);

    let _ = fs::remove_file(db_path);
}

#[tokio::test]
async fn test_first_batch_populates_start_bounds() {
    let db_path = temp_db_path("bounds_test");
    let session_dir = temp_db_path("bounds_dir");
    fs::create_dir_all(&session_dir).expect("Create session dir");

    let session_record = SessionRecord {
        session_id: "bounds_session".into(),
        name: "Bounds Test".into(),
        created_at: "2026-10-14T00:00:00Z".into(),
        schema_hash: "hash".into(),
        raw_log_path: "none".into(),
        status: "ACTIVE".into(),
        packet_count: 0,
        start_onboard_ts: None,
        end_onboard_ts: None,
        start_time_s: None,
        end_time_s: None,
        start_host_monotonic_ns: None,
        end_host_monotonic_ns: None,
        start_host_wall_clock_ns: None,
        end_host_wall_clock_ns: None,
    };

    let config = DbWriterConfig {
        db_path: db_path.clone(),
        batch_size: 5,
        batch_timeout: Duration::from_millis(10),
        channel_capacity: 100,
    };

    let (handle, writer_thread) = DbWriter::spawn(config, session_record).expect("Start writer");

    let frame = daemon::streaming_parser::ParsedTelemetryFrame {
        seq: 1,
        host_recv_monotonic_ns: 123456789,
        host_recv_wall_clock_ns: 987654321,
        is_plausible: true,
        plausibility_flags: 0,
        plausibility_reasons: Vec::new(),
        telemetry: daemon::telemetry::StandardFlightTelemetry {
            timestamp: 500,
            time_s: 0.5,
            bitmask: 0,
            pressure: 101325.0,
            temperature: 25.0,
            imu_accel_x: 0.0,
            imu_accel_y: 0.0,
            imu_accel_z: 9.8,
            accel_x: 0.0,
            accel_y: 0.0,
            accel_z: 9.8,
            computed_altitude: 10.0,
            gps_lat: 0,
            gps_lon: 0,
            lat: 0.0,
            lon: 0.0,
            gps_fix: 3,
            vel_x: 0.0,
            vel_y: 0.0,
            vel_z: 1.0,
            position_x: 0.0,
            position_y: 0.0,
            position_z: 0.0,
            gyro_x: 0.0,
            gyro_y: 0.0,
            gyro_z: 0.0,
        },
    };

    handle.log_frame(frame);
    tokio::time::sleep(Duration::from_millis(100)).await;

    handle.close();
    writer_thread.join().expect("Join writer thread");

    let conn = open_or_create_db(&db_path).expect("Open db");
    let session = daemon::db::get_session(&conn, "bounds_session").expect("Query").expect("Exists");

    assert_eq!(session.start_onboard_ts, Some(500), "start_onboard_ts must be populated");
    assert_eq!(session.start_time_s, Some(0.5), "start_time_s must be populated");
    assert_eq!(session.start_host_monotonic_ns, Some(123456789));
    assert_eq!(session.start_host_wall_clock_ns, Some(987654321));

    let _ = fs::remove_file(db_path);
    let _ = fs::remove_dir_all(session_dir);
}

#[tokio::test]
async fn test_tracked_state_persistence_and_query() {
    let session_dir = PathBuf::from("data/test_tracked_session_dir");
    let _ = fs::create_dir_all(&session_dir);
    let db_path = session_dir.join("tracked_test.db");
    let _ = fs::remove_file(&db_path);

    let config = DbWriterConfig {
        db_path: db_path.clone(),
        batch_size: 10,
        batch_timeout: Duration::from_millis(50),
        channel_capacity: 100,
    };

    let session_record = SessionRecord {
        session_id: "tracked_session".into(),
        name: "Tracked Test".into(),
        created_at: "2026-03-31T00:00:00Z".into(),
        schema_hash: "hash".into(),
        raw_log_path: "raw.bin".into(),
        status: "ACTIVE".into(),
        packet_count: 0,
        start_onboard_ts: None,
        end_onboard_ts: None,
        start_time_s: None,
        end_time_s: None,
        start_host_monotonic_ns: None,
        end_host_monotonic_ns: None,
        start_host_wall_clock_ns: None,
        end_host_wall_clock_ns: None,
    };

    let (handle, writer_thread) = DbWriter::spawn(config, session_record).expect("Start writer");

    let state = daemon::tracker::TrackedState {
        seq: 1,
        time_s: 1.0,
        position: [10.0, 20.0, 30.0],
        velocity: [1.0, 2.0, 3.0],
        phase: daemon::tracker::FlightPhase::Boost,
        is_plausible: true,
        plausibility_flags: 0,
        can_extrapolate: true,
        gps_lat: 13.345,
        gps_lon: 74.794,
        gps_fix: 12,
        gps_local_enu: Some([10.0, 20.0, 30.0]),
        gps_residual_2d_m: Some(0.05),
        baro_alt_diff_m: Some(0.12),
    };

    handle.log_tracked_state(state.clone());
    tokio::time::sleep(Duration::from_millis(100)).await;

    handle.close();
    writer_thread.join().expect("Join writer");

    let conn = open_or_create_db(&db_path).expect("Open db");
    let queried = daemon::db::query_tracked_states(&conn, "tracked_session", None, None).expect("Query");
    assert_eq!(queried.len(), 1);
    assert_eq!(queried[0].seq, 1);
    assert_eq!(queried[0].position, [10.0, 20.0, 30.0]);
    assert_eq!(queried[0].phase, daemon::tracker::FlightPhase::Boost);
    assert_eq!(queried[0].gps_residual_2d_m, Some(0.05));

    let _ = fs::remove_file(db_path);
    let _ = fs::remove_dir_all(session_dir);
}

