use crate::streaming_parser::ParsedTelemetryFrame;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::{error, info, warn};

pub const DEFAULT_DB_PATH: &str = "data/telemetry.db";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRecord {
    pub session_id: String,
    pub name: String,
    pub created_at: String,
    pub schema_hash: String,
    pub raw_log_path: String,
    pub status: String, // 'ACTIVE', 'CLOSED', 'CRASH_RECOVERED'
    pub packet_count: u64,
    pub start_onboard_ts: Option<u32>,
    pub end_onboard_ts: Option<u32>,
    pub start_time_s: Option<f64>,
    pub end_time_s: Option<f64>,
    pub start_host_monotonic_ns: Option<u64>,
    pub end_host_monotonic_ns: Option<u64>,
    pub start_host_wall_clock_ns: Option<u64>,
    pub end_host_wall_clock_ns: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventRecord {
    pub id: i64,
    pub session_id: String,
    pub event_type: String,
    pub onboard_ts: Option<u32>,
    pub host_monotonic_ns: Option<u64>,
    pub time_s: Option<f64>,
    pub payload_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownsampledRangeResult {
    pub session_id: String,
    pub start_s: f64,
    pub end_s: f64,
    pub point_count: usize,
    pub is_downsampled: bool,
    // [time[], alt[], vel[], accel_z[], press[], temp[], lat[], lon[]]
    pub columns: Vec<Vec<f64>>,
    pub column_names: Vec<String>,
}

pub fn init_db(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -64000;
        PRAGMA mmap_size = 268435456;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS sessions (
            session_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL,
            schema_hash TEXT NOT NULL,
            raw_log_path TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'CLOSED', 'CRASH_RECOVERED')),
            packet_count INTEGER NOT NULL DEFAULT 0,
            start_onboard_ts INTEGER,
            end_onboard_ts INTEGER,
            start_time_s REAL,
            end_time_s REAL,
            start_host_monotonic_ns INTEGER,
            end_host_monotonic_ns INTEGER,
            start_host_wall_clock_ns INTEGER,
            end_host_wall_clock_ns INTEGER
        );

        CREATE TABLE IF NOT EXISTS packets (
            session_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            onboard_ts INTEGER NOT NULL,
            host_monotonic_ns INTEGER NOT NULL,
            host_wall_clock_ns INTEGER NOT NULL,
            is_plausible INTEGER NOT NULL,
            plausibility_flags INTEGER NOT NULL,
            time_s REAL NOT NULL,
            bitmask INTEGER NOT NULL,
            pressure REAL NOT NULL,
            temperature REAL NOT NULL,
            computed_altitude REAL NOT NULL,
            vel_x REAL NOT NULL,
            vel_y REAL NOT NULL,
            vel_z REAL NOT NULL,
            accel_x REAL NOT NULL,
            accel_y REAL NOT NULL,
            accel_z REAL NOT NULL,
            gyro_x REAL NOT NULL,
            gyro_y REAL NOT NULL,
            gyro_z REAL NOT NULL,
            position_x REAL NOT NULL,
            position_y REAL NOT NULL,
            position_z REAL NOT NULL,
            lat REAL NOT NULL,
            lon REAL NOT NULL,
            gps_fix INTEGER NOT NULL,
            imu_accel_x REAL NOT NULL,
            imu_accel_y REAL NOT NULL,
            imu_accel_z REAL NOT NULL,
            PRIMARY KEY (session_id, seq),
            FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_packets_session_time ON packets (session_id, time_s);
        CREATE INDEX IF NOT EXISTS idx_packets_session_host_ts ON packets (session_id, host_monotonic_ns);
        CREATE INDEX IF NOT EXISTS idx_packets_session_onboard_ts ON packets (session_id, onboard_ts);

        CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            onboard_ts INTEGER,
            host_monotonic_ns INTEGER,
            time_s REAL,
            payload_json TEXT,
            FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_events_session_time ON events (session_id, time_s);

        CREATE TABLE IF NOT EXISTS tracked_states (
            session_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            time_s REAL NOT NULL,
            pos_x REAL NOT NULL,
            pos_y REAL NOT NULL,
            pos_z REAL NOT NULL,
            vel_x REAL NOT NULL,
            vel_y REAL NOT NULL,
            vel_z REAL NOT NULL,
            phase TEXT NOT NULL,
            is_plausible INTEGER NOT NULL,
            plausibility_flags INTEGER NOT NULL,
            can_extrapolate INTEGER NOT NULL,
            gps_lat REAL NOT NULL,
            gps_lon REAL NOT NULL,
            gps_fix INTEGER NOT NULL,
            gps_enu_x REAL,
            gps_enu_y REAL,
            gps_enu_z REAL,
            gps_residual_2d_m REAL,
            baro_alt_diff_m REAL,
            PRIMARY KEY (session_id, seq),
            FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_tracked_states_session_time ON tracked_states (session_id, time_s);
        "
    )?;
    Ok(())
}

pub fn open_or_create_db<P: AsRef<Path>>(path: P) -> rusqlite::Result<Connection> {
    let p = path.as_ref();
    if let Some(parent) = p.parent() {
        if !parent.exists() {
            let _ = fs::create_dir_all(parent);
        }
    }
    let conn = Connection::open(p)?;
    init_db(&conn)?;
    Ok(conn)
}

pub fn open_readonly<P: AsRef<Path>>(path: P) -> rusqlite::Result<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path.as_ref(), flags)?;
    conn.execute_batch("PRAGMA busy_timeout = 5000;")?;
    Ok(conn)
}

#[derive(Debug, Default)]
pub struct DbMetrics {
    pub queued_packets: AtomicU64,
    pub written_packets: AtomicU64,
    pub dropped_packets: AtomicU64,
    pub batch_commits: AtomicU64,
    pub last_commit_elapsed_us: AtomicU64,
}

pub enum DbWriterCommand {
    InsertFrame(Box<ParsedTelemetryFrame>),
    InsertTrackedState(Box<crate::tracker::TrackedState>),
    RecordEvent {
        event_type: String,
        onboard_ts: Option<u32>,
        host_monotonic_ns: Option<u64>,
        time_s: Option<f64>,
        payload_json: Option<String>,
    },
    Flush(tokio::sync::oneshot::Sender<()>),
    CloseSession,
}

#[derive(Clone)]
pub struct DbWriterHandle {
    sender: flume::Sender<DbWriterCommand>,
    pub metrics: Arc<DbMetrics>,
    session_id: String,
}

impl DbWriterHandle {
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Non-blocking insertion of tracked state: NEVER blocks serial ingestion.
    pub fn log_tracked_state(&self, state: crate::tracker::TrackedState) -> bool {
        match self.sender.try_send(DbWriterCommand::InsertTrackedState(Box::new(state))) {
            Ok(_) => true,
            Err(_) => false,
        }
    }

    /// Non-blocking insertion: NEVER blocks serial ingestion or WebSocket broadcasting.
    /// If the DB channel fills up due to disk stall, records drop counter and warns.
    pub fn log_frame(&self, frame: ParsedTelemetryFrame) -> bool {
        match self.sender.try_send(DbWriterCommand::InsertFrame(Box::new(frame))) {
            Ok(_) => {
                self.metrics.queued_packets.fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(flume::TrySendError::Full(_)) => {
                let dropped = self.metrics.dropped_packets.fetch_add(1, Ordering::Relaxed) + 1;
                if dropped % 100 == 1 {
                    warn!(
                        "DB WRITER OVERRUN: Queue full! SQLite disk writer stalled. Total dropped packets: {}",
                        dropped
                    );
                }
                false
            }
            Err(flume::TrySendError::Disconnected(_)) => {
                error!("DB WRITER ERROR: Background writer thread disconnected!");
                false
            }
        }
    }

    pub fn record_event(
        &self,
        event_type: &str,
        onboard_ts: Option<u32>,
        host_monotonic_ns: Option<u64>,
        time_s: Option<f64>,
        payload_json: Option<String>,
    ) {
        let _ = self.sender.try_send(DbWriterCommand::RecordEvent {
            event_type: event_type.to_string(),
            onboard_ts,
            host_monotonic_ns,
            time_s,
            payload_json,
        });
    }

    pub async fn flush(&self) {
        let (tx, rx) = tokio::sync::oneshot::channel();
        if self.sender.send_async(DbWriterCommand::Flush(tx)).await.is_ok() {
            let _ = rx.await;
        }
    }

    pub fn close(&self) {
        let _ = self.sender.try_send(DbWriterCommand::CloseSession);
    }
}

pub struct DbWriterConfig {
    pub db_path: PathBuf,
    pub batch_size: usize,
    pub batch_timeout: Duration,
    pub channel_capacity: usize,
}

impl Default for DbWriterConfig {
    fn default() -> Self {
        Self {
            db_path: PathBuf::from(DEFAULT_DB_PATH),
            batch_size: 500,
            batch_timeout: Duration::from_millis(100),
            channel_capacity: 8192,
        }
    }
}

pub struct DbWriter;

impl DbWriter {
    /// Spawns the dedicated warm-path SQLite writer thread.
    pub fn spawn(
        config: DbWriterConfig,
        session: SessionRecord,
    ) -> rusqlite::Result<(DbWriterHandle, std::thread::JoinHandle<()>)> {
        let (tx, rx) = flume::bounded(config.channel_capacity);
        let metrics = Arc::new(DbMetrics::default());
        let metrics_clone = Arc::clone(&metrics);
        let session_id = session.session_id.clone();
        let session_id_clone = session_id.clone();

        // Ensure database exists and session is registered as ACTIVE
        let conn = open_or_create_db(&config.db_path)?;
        conn.execute(
            "INSERT OR REPLACE INTO sessions (
                session_id, name, created_at, schema_hash, raw_log_path, status,
                packet_count, start_onboard_ts, start_time_s, start_host_monotonic_ns, start_host_wall_clock_ns
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10)",
            params![
                session.session_id,
                session.name,
                session.created_at,
                session.schema_hash,
                session.raw_log_path,
                session.status,
                session.start_onboard_ts,
                session.start_time_s,
                session.start_host_monotonic_ns,
                session.start_host_wall_clock_ns,
            ],
        )?;

        let thread_handle = std::thread::Builder::new()
            .name("tmit-db-writer".into())
            .spawn(move || {
                writer_loop(conn, rx, metrics_clone, session_id_clone, config.batch_size, config.batch_timeout);
            })
            .expect("Failed to spawn db-writer thread");

        let handle = DbWriterHandle {
            sender: tx,
            metrics,
            session_id,
        };

        Ok((handle, thread_handle))
    }
}

fn writer_loop(
    mut conn: Connection,
    rx: flume::Receiver<DbWriterCommand>,
    metrics: Arc<DbMetrics>,
    session_id: String,
    batch_size: usize,
    batch_timeout: Duration,
) {
    info!("DbWriter thread started for session '{}'", session_id);

    let mut pending_frames: Vec<Box<ParsedTelemetryFrame>> = Vec::with_capacity(batch_size);
    let mut pending_tracked_states: Vec<Box<crate::tracker::TrackedState>> = Vec::with_capacity(batch_size);
    let mut pending_events: Vec<(String, Option<u32>, Option<u64>, Option<f64>, Option<String>)> = Vec::new();
    let mut flush_responders: Vec<tokio::sync::oneshot::Sender<()>> = Vec::new();
    let mut last_commit = Instant::now();
    let mut session_closed = false;

    loop {
        let elapsed = last_commit.elapsed();
        let timeout = if elapsed >= batch_timeout {
            Duration::from_millis(0)
        } else {
            batch_timeout - elapsed
        };

        let cmd = if pending_frames.is_empty() && pending_tracked_states.is_empty() && pending_events.is_empty() {
            match rx.recv() {
                Ok(c) => Some(c),
                Err(_) => break,
            }
        } else {
            match rx.recv_timeout(timeout) {
                Ok(c) => Some(c),
                Err(flume::RecvTimeoutError::Timeout) => None,
                Err(flume::RecvTimeoutError::Disconnected) => break,
            }
        };

        if let Some(command) = cmd {
            match command {
                DbWriterCommand::InsertFrame(f) => {
                    pending_frames.push(f);
                }
                DbWriterCommand::InsertTrackedState(st) => {
                    pending_tracked_states.push(st);
                }
                DbWriterCommand::RecordEvent {
                    event_type,
                    onboard_ts,
                    host_monotonic_ns,
                    time_s,
                    payload_json,
                } => {
                    pending_events.push((event_type, onboard_ts, host_monotonic_ns, time_s, payload_json));
                }
                DbWriterCommand::Flush(resp) => {
                    flush_responders.push(resp);
                }
                DbWriterCommand::CloseSession => {
                    session_closed = true;
                }
            }
        }

        let should_commit = (pending_frames.len() + pending_tracked_states.len()) >= batch_size
            || last_commit.elapsed() >= batch_timeout
            || !flush_responders.is_empty()
            || session_closed;

        if should_commit && (!pending_frames.is_empty() || !pending_tracked_states.is_empty() || !pending_events.is_empty()) {
            let t0 = Instant::now();
            if let Err(e) = commit_batch(&mut conn, &session_id, &pending_frames, &pending_tracked_states, &pending_events) {
                error!("DATABASE COMMIT FAILED for session '{}': {:?}", session_id, e);
            } else {
                let duration_us = t0.elapsed().as_micros() as u64;
                metrics.written_packets.fetch_add(pending_frames.len() as u64, Ordering::Relaxed);
                metrics.batch_commits.fetch_add(1, Ordering::Relaxed);
                metrics.last_commit_elapsed_us.store(duration_us, Ordering::Relaxed);
            }

            pending_frames.clear();
            pending_tracked_states.clear();
            pending_events.clear();
            last_commit = Instant::now();

            for resp in flush_responders.drain(..) {
                let _ = resp.send(());
            }
        }

        if session_closed {
            break;
        }
    }

    if !pending_frames.is_empty() || !pending_tracked_states.is_empty() || !pending_events.is_empty() {
        let _ = commit_batch(&mut conn, &session_id, &pending_frames, &pending_tracked_states, &pending_events);
    }

    let _ = conn.execute(
        "UPDATE sessions SET status = 'CLOSED' WHERE session_id = ?1",
        params![session_id],
    );

    info!("DbWriter thread terminating cleanly for session '{}'", session_id);
}

fn commit_batch(
    conn: &mut Connection,
    session_id: &str,
    frames: &[Box<ParsedTelemetryFrame>],
    tracked_states: &[Box<crate::tracker::TrackedState>],
    events: &[(String, Option<u32>, Option<u64>, Option<f64>, Option<String>)],
) -> rusqlite::Result<()> {
    if frames.is_empty() && tracked_states.is_empty() && events.is_empty() {
        return Ok(());
    }

    let tx = conn.transaction()?;

    if !frames.is_empty() {
        let mut stmt = tx.prepare_cached(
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

        let mut last_onboard_ts = 0u32;
        let mut last_time_s = 0.0f64;
        let mut last_host_mono = 0u64;
        let mut last_host_wall = 0u64;

        for frame in frames {
            let p = &frame.telemetry;
            stmt.execute(params![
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

            last_onboard_ts = p.timestamp;
            last_time_s = p.time_s;
            last_host_mono = frame.host_recv_monotonic_ns;
            last_host_wall = frame.host_recv_wall_clock_ns;
        }

        if let Some(first_frame) = frames.first() {
            let first_p = &first_frame.telemetry;

            tx.execute(
                "UPDATE sessions SET 
                    packet_count = packet_count + ?1,
                    start_onboard_ts = COALESCE(start_onboard_ts, ?2),
                    start_time_s = COALESCE(start_time_s, ?3),
                    start_host_monotonic_ns = COALESCE(start_host_monotonic_ns, ?4),
                    start_host_wall_clock_ns = COALESCE(start_host_wall_clock_ns, ?5),
                    end_onboard_ts = ?6,
                    end_time_s = ?7,
                    end_host_monotonic_ns = ?8,
                    end_host_wall_clock_ns = ?9
                WHERE session_id = ?10",
                params![
                    frames.len() as u64,
                    first_p.timestamp,
                    first_p.time_s,
                    first_frame.host_recv_monotonic_ns,
                    first_frame.host_recv_wall_clock_ns,
                    last_onboard_ts,
                    last_time_s,
                    last_host_mono,
                    last_host_wall,
                    session_id,
                ],
            )?;
        }
    }

    if !tracked_states.is_empty() {
        let mut stmt = tx.prepare_cached(
            "INSERT OR REPLACE INTO tracked_states (
                session_id, seq, time_s, pos_x, pos_y, pos_z, vel_x, vel_y, vel_z,
                phase, is_plausible, plausibility_flags, can_extrapolate,
                gps_lat, gps_lon, gps_fix, gps_enu_x, gps_enu_y, gps_enu_z,
                gps_residual_2d_m, baro_alt_diff_m
            ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
                ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17, ?18, ?19,
                ?20, ?21
            )"
        )?;

        for st in tracked_states {
            let phase_str = st.phase.as_str();
            let (enu_x, enu_y, enu_z) = match st.gps_local_enu {
                Some(enu) => (Some(enu[0]), Some(enu[1]), Some(enu[2])),
                None => (None, None, None),
            };
            stmt.execute(params![
                session_id,
                st.seq,
                st.time_s,
                st.position[0],
                st.position[1],
                st.position[2],
                st.velocity[0],
                st.velocity[1],
                st.velocity[2],
                phase_str,
                if st.is_plausible { 1 } else { 0 },
                st.plausibility_flags,
                if st.can_extrapolate { 1 } else { 0 },
                st.gps_lat,
                st.gps_lon,
                st.gps_fix,
                enu_x,
                enu_y,
                enu_z,
                st.gps_residual_2d_m,
                st.baro_alt_diff_m,
            ])?;
        }
    }

    if !events.is_empty() {
        let mut event_stmt = tx.prepare_cached(
            "INSERT INTO events (session_id, event_type, onboard_ts, host_monotonic_ns, time_s, payload_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)"
        )?;
        for (event_type, onboard_ts, host_monotonic_ns, time_s, payload_json) in events {
            event_stmt.execute(params![
                session_id,
                event_type,
                onboard_ts,
                host_monotonic_ns,
                time_s,
                payload_json,
            ])?;
        }
    }

    tx.commit()?;
    Ok(())
}

// ─── QUERY API IMPLEMENTATIONS ──────────────────────────────────────

pub fn list_sessions(conn: &Connection) -> rusqlite::Result<Vec<SessionRecord>> {
    let mut stmt = conn.prepare(
        "SELECT session_id, name, created_at, schema_hash, raw_log_path, status,
                packet_count, start_onboard_ts, end_onboard_ts, start_time_s, end_time_s,
                start_host_monotonic_ns, end_host_monotonic_ns, start_host_wall_clock_ns, end_host_wall_clock_ns
         FROM sessions ORDER BY created_at DESC"
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(SessionRecord {
            session_id: row.get(0)?,
            name: row.get(1)?,
            created_at: row.get(2)?,
            schema_hash: row.get(3)?,
            raw_log_path: row.get(4)?,
            status: row.get(5)?,
            packet_count: row.get(6)?,
            start_onboard_ts: row.get(7)?,
            end_onboard_ts: row.get(8)?,
            start_time_s: row.get(9)?,
            end_time_s: row.get(10)?,
            start_host_monotonic_ns: row.get(11)?,
            end_host_monotonic_ns: row.get(12)?,
            start_host_wall_clock_ns: row.get(13)?,
            end_host_wall_clock_ns: row.get(14)?,
        })
    })?;

    let mut sessions = Vec::new();
    for r in rows {
        sessions.push(r?);
    }
    Ok(sessions)
}

pub fn get_session(conn: &Connection, session_id: &str) -> rusqlite::Result<Option<SessionRecord>> {
    let mut stmt = conn.prepare(
        "SELECT session_id, name, created_at, schema_hash, raw_log_path, status,
                packet_count, start_onboard_ts, end_onboard_ts, start_time_s, end_time_s,
                start_host_monotonic_ns, end_host_monotonic_ns, start_host_wall_clock_ns, end_host_wall_clock_ns
         FROM sessions WHERE session_id = ?1"
    )?;

    let mut rows = stmt.query_map(params![session_id], |row| {
        Ok(SessionRecord {
            session_id: row.get(0)?,
            name: row.get(1)?,
            created_at: row.get(2)?,
            schema_hash: row.get(3)?,
            raw_log_path: row.get(4)?,
            status: row.get(5)?,
            packet_count: row.get(6)?,
            start_onboard_ts: row.get(7)?,
            end_onboard_ts: row.get(8)?,
            start_time_s: row.get(9)?,
            end_time_s: row.get(10)?,
            start_host_monotonic_ns: row.get(11)?,
            end_host_monotonic_ns: row.get(12)?,
            start_host_wall_clock_ns: row.get(13)?,
            end_host_wall_clock_ns: row.get(14)?,
        })
    })?;

    if let Some(row) = rows.next() {
        Ok(Some(row?))
    } else {
        Ok(None)
    }
}

pub fn query_range_downsampled(
    conn: &Connection,
    session_id: &str,
    start_s: f64,
    end_s: f64,
    resolution: usize,
) -> rusqlite::Result<DownsampledRangeResult> {
    let resolution = resolution.clamp(50, 5000);
    let column_names = vec![
        "time".to_string(),
        "altitude".to_string(),
        "velocity".to_string(),
        "accel_z".to_string(),
        "pressure".to_string(),
        "temperature".to_string(),
        "lat".to_string(),
        "lon".to_string(),
    ];

    if end_s <= start_s {
        return Ok(DownsampledRangeResult {
            session_id: session_id.to_string(),
            start_s,
            end_s,
            point_count: 0,
            is_downsampled: false,
            columns: (0..8).map(|_| Vec::new()).collect(),
            column_names,
        });
    }

    let bucket_width = (end_s - start_s) / (resolution as f64);
    let mut bucket_stmt = conn.prepare_cached(
        "SELECT 
            CAST((time_s - ?1) / ?2 AS INTEGER) AS b,
            MIN(time_s), MAX(time_s),
            MIN(computed_altitude), MAX(computed_altitude),
            MIN(vel_z), MAX(vel_z),
            MIN(accel_z), MAX(accel_z),
            MIN(pressure), MAX(pressure),
            MIN(temperature), MAX(temperature),
            MIN(lat), MAX(lat),
            MIN(lon), MAX(lon),
            COUNT(*)
         FROM packets
         WHERE session_id = ?3 AND time_s BETWEEN ?1 AND ?4
         GROUP BY b
         ORDER BY b ASC"
    )?;

    let mut cols: Vec<Vec<f64>> = (0..8).map(|_| Vec::with_capacity(resolution * 2)).collect();
    let mut total_rows_seen = 0usize;

    let rows = bucket_stmt.query_map(params![start_s, bucket_width, session_id, end_s], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, f64>(1)?,
            r.get::<_, f64>(2)?,
            r.get::<_, f64>(3)?,
            r.get::<_, f64>(4)?,
            r.get::<_, f64>(5)?,
            r.get::<_, f64>(6)?,
            r.get::<_, f64>(7)?,
            r.get::<_, f64>(8)?,
            r.get::<_, f64>(9)?,
            r.get::<_, f64>(10)?,
            r.get::<_, f64>(11)?,
            r.get::<_, f64>(12)?,
            r.get::<_, f64>(13)?,
            r.get::<_, f64>(14)?,
            r.get::<_, f64>(15)?,
            r.get::<_, f64>(16)?,
            r.get::<_, usize>(17)?, // count in bucket
        ))
    })?;

    let mut point_count = 0;
    for r in rows {
        let (
            _bucket,
            t_min, t_max,
            alt_min, alt_max,
            vel_min, vel_max,
            acc_min, acc_max,
            p_min, p_max,
            temp_min, temp_max,
            lat_min, lat_max,
            lon_min, lon_max,
            cnt,
        ) = r?;

        total_rows_seen += cnt;

        cols[0].push(t_min);
        cols[1].push(alt_min);
        cols[2].push(vel_min);
        cols[3].push(acc_min);
        cols[4].push(p_min);
        cols[5].push(temp_min);
        cols[6].push(lat_min);
        cols[7].push(lon_min);
        point_count += 1;

        if (t_max - t_min).abs() > 1e-6 {
            cols[0].push(t_max);
            cols[1].push(alt_max);
            cols[2].push(vel_max);
            cols[3].push(acc_max);
            cols[4].push(p_max);
            cols[5].push(temp_max);
            cols[6].push(lat_max);
            cols[7].push(lon_max);
            point_count += 1;
        }
    }

    let is_downsampled = total_rows_seen > point_count;

    Ok(DownsampledRangeResult {
        session_id: session_id.to_string(),
        start_s,
        end_s,
        point_count,
        is_downsampled,
        columns: cols,
        column_names,
    })
}

pub fn query_events(conn: &Connection, session_id: &str) -> rusqlite::Result<Vec<EventRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, session_id, event_type, onboard_ts, host_monotonic_ns, time_s, payload_json
         FROM events WHERE session_id = ?1 ORDER BY time_s ASC, id ASC"
    )?;

    let rows = stmt.query_map(params![session_id], |row| {
        Ok(EventRecord {
            id: row.get(0)?,
            session_id: row.get(1)?,
            event_type: row.get(2)?,
            onboard_ts: row.get(3)?,
            host_monotonic_ns: row.get(4)?,
            time_s: row.get(5)?,
            payload_json: row.get(6)?,
        })
    })?;

    let mut events = Vec::new();
    for r in rows {
        events.push(r?);
    }
    Ok(events)
}

pub fn import_csv_to_session(
    conn: &mut Connection,
    session_name: &str,
    csv_text: &str,
) -> Result<SessionRecord, Box<dyn std::error::Error>> {
    let now = chrono::Utc::now();
    let session_id = format!("csv-{}", now.format("%Y%m%d-%H%M%S-%3f"));
    let created_at = now.to_rfc3339();

    let lines: Vec<&str> = csv_text.lines().collect();
    if lines.is_empty() {
        return Err("Empty CSV".into());
    }

    let header = lines[0];
    let headers: Vec<&str> = header.split(',').map(|s| s.trim()).collect();
    let time_idx = headers.iter().position(|h| h.to_lowercase().contains("time")).unwrap_or(0);
    let time_header = headers.get(time_idx).map(|s| s.to_lowercase()).unwrap_or_default();

    let is_ms = {
        let first_val = lines.get(1).and_then(|l| l.split(',').nth(time_idx)).and_then(|v| v.trim().parse::<f64>().ok());
        let second_val = lines.get(2).and_then(|l| l.split(',').nth(time_idx)).and_then(|v| v.trim().parse::<f64>().ok());
        match (first_val, second_val) {
            (Some(v1), Some(v2)) if (v2 - v1).abs() >= 10.0 && !time_header.contains("_s") && !time_header.contains("(s)") => true,
            _ => time_header.contains("ms"),
        }
    };

    let alt_idx = headers.iter().position(|h| h.to_lowercase().contains("alt"));
    let vel_idx = headers.iter().position(|h| h.to_lowercase().contains("vel"));
    let acc_idx = headers.iter().position(|h| h.to_lowercase().contains("acc"));
    let press_idx = headers.iter().position(|h| h.to_lowercase().contains("pres"));
    let temp_idx = headers.iter().position(|h| h.to_lowercase().contains("temp"));
    let lat_idx = headers.iter().position(|h| h.to_lowercase().contains("lat"));
    let lon_idx = headers.iter().position(|h| h.to_lowercase().contains("lon") || h.to_lowercase().contains("lng"));

    let tx = conn.transaction()?;

    tx.execute(
        "INSERT INTO sessions (
            session_id, name, created_at, schema_hash, raw_log_path, status, packet_count
        ) VALUES (?1, ?2, ?3, 'imported_csv', 'none', 'CLOSED', 0)",
        params![session_id, session_name, created_at],
    )?;

    let mut insert_stmt = tx.prepare_cached(
        "INSERT INTO packets (
            session_id, seq, onboard_ts, host_monotonic_ns, host_wall_clock_ns,
            is_plausible, plausibility_flags, time_s, bitmask, pressure, temperature,
            computed_altitude, vel_x, vel_y, vel_z, accel_x, accel_y, accel_z,
            gyro_x, gyro_y, gyro_z, position_x, position_y, position_z,
            lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
        ) VALUES (
            ?1, ?2, ?3, ?4, ?5, 1, 0, ?6, 0, ?7, ?8,
            ?9, 0, 0, ?10, 0, 0, ?11,
            0, 0, 0, 0, 0, 0,
            ?12, ?13, 3, 0, 0, 0
        )"
    )?;

    let mut count = 0u64;
    let mut start_time = None;
    let mut end_time = None;

    for (seq, line) in lines.iter().skip(1).enumerate() {
        let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
        if parts.is_empty() || (parts.len() == 1 && parts[0].is_empty()) {
            continue;
        }

        let raw_t = parts.get(time_idx).and_then(|v| v.parse::<f64>().ok()).unwrap_or(seq as f64 * 0.1);
        let time_s = if is_ms { raw_t / 1000.0 } else { raw_t };

        if start_time.is_none() {
            start_time = Some(time_s);
        }
        end_time = Some(time_s);

        let alt = alt_idx.and_then(|idx| parts.get(idx)).and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
        let vel = vel_idx.and_then(|idx| parts.get(idx)).and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
        let acc = acc_idx.and_then(|idx| parts.get(idx)).and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
        let press = press_idx.and_then(|idx| parts.get(idx)).and_then(|v| v.parse::<f32>().ok()).unwrap_or(101325.0);
        let temp = temp_idx.and_then(|idx| parts.get(idx)).and_then(|v| v.parse::<f32>().ok()).unwrap_or(25.0);
        let mut lat = lat_idx.and_then(|idx| parts.get(idx)).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
        let mut lon = lon_idx.and_then(|idx| parts.get(idx)).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);

        if lat.abs() > 90.0 { lat /= 10_000_000.0; }
        if lon.abs() > 180.0 { lon /= 10_000_000.0; }

        let onboard_ts = if is_ms { raw_t as u32 } else { (time_s * 1000.0) as u32 };
        let host_ts = (time_s * 1_000_000_000.0) as u64;

        insert_stmt.execute(params![
            session_id,
            (seq + 1) as u64,
            onboard_ts,
            host_ts,
            host_ts,
            time_s,
            press,
            temp,
            alt,
            vel,
            acc,
            lat,
            lon,
        ])?;
        count += 1;
    }

    drop(insert_stmt);

    let start_onboard = start_time.map(|t| (t * 1000.0) as u32);
    let end_onboard = end_time.map(|t| (t * 1000.0) as u32);

    tx.execute(
        "UPDATE sessions SET 
            packet_count = ?1,
            start_time_s = ?2,
            end_time_s = ?3,
            start_onboard_ts = ?4,
            end_onboard_ts = ?5
         WHERE session_id = ?6",
        params![count, start_time, end_time, start_onboard, end_onboard, session_id],
    )?;

    tx.commit()?;

    let session = get_session(conn, &session_id)?
        .ok_or_else(|| "Failed to retrieve imported session")?;
    Ok(session)
}

pub fn query_tracked_states(
    conn: &Connection,
    session_id: &str,
    start_s: Option<f64>,
    end_s: Option<f64>,
) -> rusqlite::Result<Vec<crate::tracker::TrackedState>> {
    let mut sql = "SELECT seq, time_s, pos_x, pos_y, pos_z, vel_x, vel_y, vel_z,
                          phase, is_plausible, plausibility_flags, can_extrapolate,
                          gps_lat, gps_lon, gps_fix, gps_enu_x, gps_enu_y, gps_enu_z,
                          gps_residual_2d_m, baro_alt_diff_m
                   FROM tracked_states
                   WHERE session_id = ?1".to_string();

    let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(session_id.to_string())];
    if let Some(s) = start_s {
        sql.push_str(" AND time_s >= ?");
        params_vec.push(Box::new(s));
    }
    if let Some(e) = end_s {
        sql.push_str(" AND time_s <= ?");
        params_vec.push(Box::new(e));
    }
    sql.push_str(" ORDER BY seq ASC");

    let params_refs: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(&params_refs[..], |row| {
        let phase_str: String = row.get(8)?;
        let phase = match phase_str.as_str() {
            "Pad" => crate::tracker::FlightPhase::Pad,
            "Boost" => crate::tracker::FlightPhase::Boost,
            "Coast" => crate::tracker::FlightPhase::Coast,
            "DrogueDescent" => crate::tracker::FlightPhase::DrogueDescent,
            "MainDescent" => crate::tracker::FlightPhase::MainDescent,
            "Landed" => crate::tracker::FlightPhase::Landed,
            _ => crate::tracker::FlightPhase::Unknown,
        };
        let is_plausible_int: i32 = row.get(9)?;
        let can_extrapolate_int: i32 = row.get(11)?;

        let enu_x: Option<f32> = row.get(15)?;
        let enu_y: Option<f32> = row.get(16)?;
        let enu_z: Option<f32> = row.get(17)?;
        let gps_local_enu = match (enu_x, enu_y, enu_z) {
            (Some(x), Some(y), Some(z)) => Some([x, y, z]),
            _ => None,
        };

        Ok(crate::tracker::TrackedState {
            seq: row.get(0)?,
            time_s: row.get(1)?,
            position: [row.get(2)?, row.get(3)?, row.get(4)?],
            velocity: [row.get(5)?, row.get(6)?, row.get(7)?],
            phase,
            is_plausible: is_plausible_int != 0,
            plausibility_flags: row.get(10)?,
            can_extrapolate: can_extrapolate_int != 0,
            gps_lat: row.get(12)?,
            gps_lon: row.get(13)?,
            gps_fix: row.get(14)?,
            gps_local_enu,
            gps_residual_2d_m: row.get(18)?,
            baro_alt_diff_m: row.get(19)?,
        })
    })?;

    let mut res = Vec::new();
    for r in rows {
        res.push(r?);
    }
    Ok(res)
}
