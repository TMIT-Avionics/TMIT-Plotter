use daemon::telemetry::StandardFlightTelemetry;
use daemon::tracker::{
    DirectTracker, FlightPhase, FLAG_ALT_JUMP, FLAG_NAN_OR_INF, FLAG_PACKET_GAP,
    FLAG_TIME_BACKWARDS, FLAG_TIME_DUPLICATE, FLAG_VEL_JUMP,
};

fn sample_packet(_seq: u32, ts_ms: u32, pos: [f32; 3], vel: [f32; 3], bitmask: u8) -> StandardFlightTelemetry {
    StandardFlightTelemetry {
        timestamp: ts_ms,
        time_s: (ts_ms as f64) / 1000.0,
        bitmask,
        pressure: 101325.0,
        temperature: 25.0,
        imu_accel_x: 0.0,
        imu_accel_y: 0.0,
        imu_accel_z: 9.8,
        accel_x: 0.0,
        accel_y: 0.0,
        accel_z: if bitmask == 7 && vel[2] < 100.0 { 40.0 } else { -9.8 },
        computed_altitude: 60.0 + pos[2],
        gps_lat: 133451030 + (pos[1] * 90.0) as i32,
        gps_lon: 747946280 + (pos[0] * 90.0) as i32,
        lat: 13.345103 + (pos[1] as f64 * 0.000009),
        lon: 74.794628 + (pos[0] as f64 * 0.000009),
        gps_fix: 12,
        vel_x: vel[0],
        vel_y: vel[1],
        vel_z: vel[2],
        position_x: pos[0],
        position_y: pos[1],
        position_z: pos[2],
        gyro_x: 0.0,
        gyro_y: 0.0,
        gyro_z: 0.0,
    }
}

#[test]
fn test_direct_tracker_exact_value_match() {
    let mut tracker = DirectTracker::new();

    let p1 = sample_packet(1, 0, [10.5, 20.25, 0.0], [1.0, 2.0, 0.0], 3);
    let s1 = tracker.process_packet(p1.clone());

    assert_eq!(s1.position, [10.5, 20.25, 0.0], "Position must match packet exactly");
    assert_eq!(s1.velocity, [1.0, 2.0, 0.0], "Velocity must match packet exactly");
    assert_eq!(s1.time_s, 0.0);
    assert_eq!(s1.phase, FlightPhase::Pad);
    assert!(s1.is_plausible);
    assert!(s1.can_extrapolate);
}

#[test]
fn test_nan_and_inf_plausibility_flagging() {
    let mut tracker = DirectTracker::new();

    let mut p_nan = sample_packet(1, 200, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 3);
    p_nan.position_z = f32::NAN;

    let s = tracker.process_packet(p_nan);
    assert!(!s.is_plausible, "NaN in position must flag packet implausible");
    assert!((s.plausibility_flags & FLAG_NAN_OR_INF) != 0);
    assert!(!s.can_extrapolate, "Renderer must NEVER extrapolate from NaN packet");
}

#[test]
fn test_duplicate_and_backwards_timestamp_handling() {
    let mut tracker = DirectTracker::new();

    let p1 = sample_packet(1, 1000, [0.0, 0.0, 10.0], [0.0, 0.0, 50.0], 7);
    let s1 = tracker.process_packet(p1);
    assert!(s1.is_plausible);
    assert!(s1.can_extrapolate);

    // Duplicate timestamp
    let p_dup = sample_packet(2, 1000, [0.0, 0.0, 10.0], [0.0, 0.0, 50.0], 7);
    let s_dup = tracker.process_packet(p_dup);
    assert!((s_dup.plausibility_flags & FLAG_TIME_DUPLICATE) != 0);
    assert!(!s_dup.can_extrapolate, "Must not extrapolate duplicate timestamps");
    assert_eq!(tracker.counters.duplicates, 1);

    // Backwards timestamp (out-of-order)
    let p_back = sample_packet(3, 800, [0.0, 0.0, 5.0], [0.0, 0.0, 40.0], 7);
    let s_back = tracker.process_packet(p_back);
    assert!((s_back.plausibility_flags & FLAG_TIME_BACKWARDS) != 0);
    assert!(!s_back.can_extrapolate, "Must not extrapolate backwards timestamps");
    assert_eq!(tracker.counters.backwards_timestamps, 1);
}

#[test]
fn test_packet_gap_detection() {
    let mut tracker = DirectTracker::new();

    let p1 = sample_packet(1, 1000, [0.0, 0.0, 10.0], [0.0, 0.0, 50.0], 7);
    tracker.process_packet(p1);

    // Missing packets: jump from 1000ms to 1600ms (gap of 600ms > 400ms threshold)
    let p2 = sample_packet(2, 1600, [0.0, 0.0, 40.0], [0.0, 0.0, 50.0], 7);
    let s2 = tracker.process_packet(p2);

    assert!((s2.plausibility_flags & FLAG_PACKET_GAP) != 0);
    assert_eq!(tracker.counters.gaps, 1);
    assert!(s2.can_extrapolate, "Can still extrapolate across gap if packet itself is valid");
}

#[test]
fn test_pad_gps_running_average_and_locking() {
    let mut tracker = DirectTracker::new();

    // 3 Pad samples with slight GPS noise
    let p1 = sample_packet(1, 0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 3);
    tracker.process_packet(p1);
    assert_eq!(tracker.pad_gps_ref().sample_count, 1);
    assert!(!tracker.pad_gps_ref().is_locked);

    let mut p2 = sample_packet(2, 200, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 3);
    p2.lat = 13.345105;
    tracker.process_packet(p2);
    assert_eq!(tracker.pad_gps_ref().sample_count, 2);

    // Liftoff into Boost phase
    let p3 = sample_packet(3, 400, [0.0, 0.0, 5.0], [0.0, 0.0, 25.0], 7);
    let s3 = tracker.process_packet(p3);
    assert_eq!(s3.phase, FlightPhase::Boost);
    assert!(tracker.pad_gps_ref().is_locked, "Pad GPS must lock upon entering Boost");
    assert!(s3.gps_local_enu.is_some());
    assert!(s3.gps_residual_2d_m.is_some());
}

#[test]
fn test_phase_decoding_and_kinematic_fallback() {
    let mut tracker = DirectTracker::new();

    // Standard Bitmask mapping
    let pad = tracker.process_packet(sample_packet(1, 0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 3));
    assert_eq!(pad.phase, FlightPhase::Pad);

    let drogue = tracker.process_packet(sample_packet(2, 14000, [0.0, 0.0, 1000.0], [0.0, 0.0, -15.0], 15));
    assert_eq!(drogue.phase, FlightPhase::DrogueDescent);

    let main = tracker.process_packet(sample_packet(3, 19000, [0.0, 0.0, 900.0], [0.0, 0.0, -5.0], 31));
    assert_eq!(main.phase, FlightPhase::MainDescent);

    let landed = tracker.process_packet(sample_packet(4, 23000, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 63));
    assert_eq!(landed.phase, FlightPhase::Landed);

    // Bitmask is unknown/zero: verify kinematic fallback
    let mut p_boost = sample_packet(5, 24000, [0.0, 0.0, 100.0], [0.0, 0.0, 40.0], 0);
    p_boost.accel_z = 30.0;
    let boost_fallback = tracker.process_packet(p_boost);
    assert_eq!(boost_fallback.phase, FlightPhase::Boost, "Kinematic fallback must detect boost from high accel_z and vel_z");

    let mut p_coast = sample_packet(6, 24200, [0.0, 0.0, 200.0], [0.0, 0.0, 30.0], 0);
    p_coast.accel_z = -9.8;
    let coast_fallback = tracker.process_packet(p_coast);
    assert_eq!(coast_fallback.phase, FlightPhase::Coast, "Kinematic fallback must detect coast from positive vel_z and negative accel_z");
}

#[test]
fn test_out_of_order_does_not_corrupt_subsequent_jump_rate() {
    let mut tracker = DirectTracker::new();

    // Packet 1: t = 1000ms, alt = 100.0m
    let mut p1 = sample_packet(1, 1000, [0.0, 0.0, 100.0], [0.0, 0.0, 100.0], 7);
    p1.computed_altitude = 100.0;
    let s1 = tracker.process_packet(p1);
    assert!(s1.is_plausible);

    // Packet 2: t = 1200ms, alt = 120.0m (rate = 20m / 0.2s = 100 m/s, well within 1500 limit)
    let mut p2 = sample_packet(2, 1200, [0.0, 0.0, 120.0], [0.0, 0.0, 100.0], 7);
    p2.computed_altitude = 120.0;
    let s2 = tracker.process_packet(p2);
    assert!(s2.is_plausible);

    // Packet 3: t = 800ms (out-of-order backwards), alt = 80.0m
    let mut p3 = sample_packet(3, 800, [0.0, 0.0, 80.0], [0.0, 0.0, 100.0], 7);
    p3.computed_altitude = 80.0;
    let s3 = tracker.process_packet(p3);
    assert!((s3.plausibility_flags & FLAG_TIME_BACKWARDS) != 0);

    // Packet 4: t = 1400ms, alt = 140.0m
    // Must be compared against Packet 2 (1200ms, 120m) -> dt = 200ms, d_alt = 20m (100 m/s)
    // NOT against Packet 3 (800ms, 80m)
    let mut p4 = sample_packet(4, 1400, [0.0, 0.0, 140.0], [0.0, 0.0, 100.0], 7);
    p4.computed_altitude = 140.0;
    let s4 = tracker.process_packet(p4);
    assert_eq!(
        s4.plausibility_flags & (FLAG_ALT_JUMP | FLAG_VEL_JUMP),
        0,
        "Subsequent forward packet must evaluate against last forward packet, not out-of-order packet"
    );
    assert!(s4.is_plausible);
    assert!(s4.can_extrapolate);
}

#[test]
fn test_nan_gps_coordinates_quarantined() {
    let mut tracker = DirectTracker::new();

    let mut p_nan = sample_packet(1, 200, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 3);
    p_nan.lat = f64::NAN;
    p_nan.lon = f64::INFINITY;

    let s = tracker.process_packet(p_nan);
    assert!((s.plausibility_flags & FLAG_NAN_OR_INF) != 0, "Non-finite lat/lon must trigger FLAG_NAN_OR_INF");
    assert!(!s.is_plausible);
    assert!(!s.can_extrapolate);
    assert_eq!(tracker.pad_gps_ref().sample_count, 0, "Pad GPS must reject non-finite GPS coordinates");
    assert!(s.gps_local_enu.is_none());
    assert!(s.gps_residual_2d_m.is_none());

    let reasons = daemon::tracker::explain_flags(s.plausibility_flags);
    assert!(reasons.contains(&"non-finite (NaN/Inf) field detected"));
}

#[test]
fn test_lost_gps_fix_emits_none_residuals() {
    let mut tracker = DirectTracker::new();

    // 5 Pad packets with valid GPS fixes (establishes pad reference)
    for i in 1..=5 {
        let p = sample_packet(i, i * 200, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 3);
        tracker.process_packet(p);
    }
    assert_eq!(tracker.pad_gps_ref().sample_count, 5);

    // Lost GPS fix: sats = 0, lat = 0.0, lon = 0.0
    let mut p_lost = sample_packet(6, 1200, [10.0, 20.0, 30.0], [0.0, 0.0, 0.0], 7);
    p_lost.gps_fix = 0;
    p_lost.gps_lat = 0;
    p_lost.gps_lon = 0;
    p_lost.lat = 0.0;
    p_lost.lon = 0.0;

    let s = tracker.process_packet(p_lost);
    assert!(s.gps_local_enu.is_none(), "Lost GPS fix must emit None for local ENU");
    assert!(s.gps_residual_2d_m.is_none(), "Lost GPS fix must NOT compute 8000+ km Null Island residual");
}

#[test]
fn test_independent_baro_pressure_cross_check() {
    let mut tracker = DirectTracker::new();

    // Pad sample establishing 101,325 Pa pad pressure reference
    let mut p_pad = sample_packet(1, 0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 3);
    p_pad.pressure = 101325.0;
    let s_pad = tracker.process_packet(p_pad);
    assert_eq!(s_pad.baro_alt_diff_m, Some(0.0));

    // Flight packet at apogee: 89,874 Pa corresponds to ~1000m pressure altitude
    // When position_z = 1000.0, baro_alt_diff_m should be close to 0 (< 2.0m)
    let mut p_1000m = sample_packet(2, 5000, [0.0, 0.0, 1000.0], [0.0, 0.0, 0.0], 7);
    p_1000m.pressure = 89874.0;
    let s_1000m = tracker.process_packet(p_1000m);
    assert!(s_1000m.baro_alt_diff_m.is_some());
    let diff = s_1000m.baro_alt_diff_m.unwrap();
    assert!(diff < 2.0, "Expected baro alt diff < 2.0m at 1000m, got {:.2}m", diff);

    // Discrepant packet: pressure is 89,874 Pa (~1000m), but position_z is 1050.0m
    let mut p_offset = sample_packet(3, 5200, [0.0, 0.0, 1050.0], [0.0, 0.0, 0.0], 7);
    p_offset.pressure = 89874.0;
    let s_offset = tracker.process_packet(p_offset);
    let diff_offset = s_offset.baro_alt_diff_m.unwrap();
    assert!(
        (diff_offset - 50.0).abs() < 2.0,
        "Expected baro alt diff ~50m, got {:.2}m",
        diff_offset
    );
}

#[test]
fn test_nan_altitude_total_cmp_safe() {
    let mut v = [f32::NAN, 10.0, 500.0, -20.0, f32::INFINITY];
    v.sort_by(|a, b| a.total_cmp(b));
    assert_eq!(v[0], -20.0);
    assert_eq!(v[1], 10.0);
    assert_eq!(v[2], 500.0);
    assert_eq!(v[3], f32::INFINITY);
    assert!(v[4].is_nan());
}

#[test]
fn test_tracker_channel_drop_oldest_non_blocking() {
    let (tx, rx) = flume::bounded::<daemon::telemetry::StandardFlightTelemetry>(4);
    let rx_drain = rx.clone();

    // Fill channel to capacity
    for i in 0..4 {
        let p = sample_packet(i, i * 200, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 3);
        assert!(tx.try_send(p).is_ok());
    }
    assert!(tx.is_full());

    // Next send with drop-oldest policy:
    if tx.is_full() {
        let dropped = rx_drain.try_recv().expect("Drain oldest");
        assert_eq!(dropped.timestamp, 0); // oldest packet dropped
    }
    let p_new = sample_packet(5, 1000, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 7);
    assert!(tx.try_send(p_new).is_ok());

    // Killing receiver (dropping rx) leaves try_send harmless (non-blocking, never panics)
    drop(rx);
    drop(rx_drain);
    let p_after_kill = sample_packet(6, 1200, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0], 7);
    let send_res = tx.try_send(p_after_kill);
    assert!(send_res.is_err(), "Send after kill returns Err without blocking or panicking");
}
