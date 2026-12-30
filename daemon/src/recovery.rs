use crate::raw_logger::SessionReader;
use crate::streaming_parser::StreamingParser;
use rusqlite::{params, Connection};
use std::path::Path;
use tracing::{error, info, warn};

#[derive(Debug, Clone)]
pub struct CrashRecoveryReport {
    pub session_id: String,
    pub recovered_packets: usize,
    pub final_seq: u64,
}

/// Detects any uncleanly shut down sessions on daemon startup,
/// finishes indexing from the raw log tail, and marks them as CRASH_RECOVERED.
pub fn run_startup_crash_recovery(conn: &mut Connection) -> Result<Vec<CrashRecoveryReport>, Box<dyn std::error::Error>> {
    info!("Running startup crash recovery scan...");

    let mut stmt = conn.prepare(
        "SELECT session_id, raw_log_path FROM sessions WHERE status = 'ACTIVE'"
    )?;

    let active_sessions: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .filter_map(|r| r.ok())
        .collect();
    drop(stmt);

    if active_sessions.is_empty() {
        info!("Crash recovery: No unclean sessions found. Database is clean.");
        return Ok(Vec::new());
    }

    warn!("Crash recovery: Found {} unclean active session(s)!", active_sessions.len());
    let mut reports = Vec::new();

    for (session_id, raw_log_path) in active_sessions {
        let p = Path::new(&raw_log_path);
        if !p.exists() {
            error!(
                "Crash recovery: Raw log for session '{}' not found at '{:?}'! Marking as CLOSED.",
                session_id, raw_log_path
            );
            conn.execute(
                "UPDATE sessions SET status = 'CLOSED' WHERE session_id = ?1",
                params![session_id],
            )?;
            continue;
        }

        // Get max seq already indexed
        let max_seq: u64 = {
            let mut max_seq_stmt = conn.prepare_cached(
                "SELECT COALESCE(MAX(seq), 0) FROM packets WHERE session_id = ?1"
            )?;
            max_seq_stmt.query_row(params![session_id], |r| r.get(0))?
        };

        // Open raw log and parse from beginning
        let (_header, records) = SessionReader::read_file(p)?;
        let mut parser = StreamingParser::new();
        let mut recovered_frames = Vec::new();

        for chunk in records {
            let frames = parser.feed(&chunk.data, chunk.monotonic_ns, chunk.wall_clock_ns);
            for f in frames {
                if f.seq > max_seq {
                    recovered_frames.push(f);
                }
            }
        }

        let recovered_count = recovered_frames.len();
        let final_seq = if recovered_count > 0 {
            recovered_frames.last().unwrap().seq
        } else {
            max_seq
        };

        if recovered_count > 0 {
            let tx = conn.transaction()?;
            let mut insert_stmt = tx.prepare_cached(
                "INSERT OR REPLACE INTO packets (
                    session_id, seq, onboard_ts, host_monotonic_ns, host_wall_clock_ns,
                    is_plausible, plausibility_flags, time_s, bitmask, pressure, temperature,
                    computed_altitude, vel_x, vel_y, vel_z, accel_x, accel_y, accel_z,
                    gyro_x, gyro_y, gyro_z, position_x, position_y, position_z,
                    lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                    ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20,
                    ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30
                )"
            )?;

            let last_frame = recovered_frames.last().unwrap();
            let last_p = &last_frame.telemetry;

            for frame in &recovered_frames {
                let p = &frame.telemetry;
                insert_stmt.execute(params![
                    session_id,
                    frame.seq,
                    p.timestamp,
                    frame.host_recv_monotonic_ns,
                    frame.host_recv_wall_clock_ns,
                    if frame.is_plausible { 1 } else { 0 },
                    frame.plausibility_flags,
                    p.time_s,
                    p.bitmask,
                    p.pressure,
                    p.temperature,
                    p.computed_altitude,
                    p.vel_x,
                    p.vel_y,
                    p.vel_z,
                    p.accel_x,
                    p.accel_y,
                    p.accel_z,
                    p.gyro_x,
                    p.gyro_y,
                    p.gyro_z,
                    p.position_x,
                    p.position_y,
                    p.position_z,
                    p.lat,
                    p.lon,
                    p.gps_fix,
                    p.imu_accel_x,
                    p.imu_accel_y,
                    p.imu_accel_z,
                ])?;
            }

            drop(insert_stmt);

            tx.execute(
                "UPDATE sessions SET
                    status = 'CRASH_RECOVERED',
                    packet_count = packet_count + ?1,
                    end_onboard_ts = ?2,
                    end_time_s = ?3,
                    end_host_monotonic_ns = ?4,
                    end_host_wall_clock_ns = ?5
                 WHERE session_id = ?6",
                params![
                    recovered_count as u64,
                    last_p.timestamp,
                    last_p.time_s,
                    last_frame.host_recv_monotonic_ns,
                    last_frame.host_recv_wall_clock_ns,
                    session_id,
                ],
            )?;

            tx.commit()?;
        } else {
            conn.execute(
                "UPDATE sessions SET status = 'CRASH_RECOVERED' WHERE session_id = ?1",
                params![session_id],
            )?;
        }

        info!(
            "Crash recovery: Session '{}' successfully recovered! Finished indexing {} packets from raw log tail. Status set to CRASH_RECOVERED.",
            session_id, recovered_count
        );

        reports.push(CrashRecoveryReport {
            session_id,
            recovered_packets: recovered_count,
            final_seq,
        });
    }

    Ok(reports)
}
