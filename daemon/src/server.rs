use crate::broadcaster::{Broadcaster, ClientMetricsSnapshot, ServerWireMessage};
use crate::db::{
    get_session, list_sessions, open_readonly, query_events, query_range_downsampled,
    DownsampledRangeResult, EventRecord, SessionRecord,
};
use rusqlite::params;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tower_http::cors::{Any, CorsLayer};
use tracing::{debug, error, info, warn};

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub bind_addr: SocketAddr,
    pub client_queue_capacity: usize,
    pub stall_timeout: Duration,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 3001)),
            client_queue_capacity: 128,
            stall_timeout: Duration::from_secs(5),
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub broadcaster: Broadcaster,
    pub start_time: Instant,
    pub session_path: Arc<PathBuf>,
    pub packets_received: Arc<AtomicU64>,
    pub metrics: Arc<crate::raw_logger::RawLoggerMetrics>,
    pub serial_connected: Arc<AtomicBool>,
    pub db_path: Arc<PathBuf>,
    pub tracker_enabled: Option<Arc<AtomicBool>>,
    pub auth_token: Arc<String>,
    pub serial_manager: Option<crate::serial_manager::SerialManager>,
    pub server_port: u16,
    pub is_public: bool,
    pub shutdown_tx: Option<tokio::sync::broadcast::Sender<()>>,
}

impl AppState {
    pub fn test_default(broadcaster: Broadcaster, db_path: PathBuf) -> Self {
        Self {
            broadcaster,
            start_time: Instant::now(),
            session_path: Arc::new(PathBuf::from("/tmp/test_session.bin")),
            packets_received: Arc::new(AtomicU64::new(42)),
            metrics: Arc::new(crate::raw_logger::RawLoggerMetrics::new()),
            serial_connected: Arc::new(AtomicBool::new(true)),
            db_path: Arc::new(db_path),
            tracker_enabled: None,
            auth_token: Arc::new("test-token".into()),
            serial_manager: None,
            server_port: 3000,
            is_public: false,
            shutdown_tx: None,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ApiStatusResponse {
    pub uptime_s: f64,
    pub serial_connected: bool,
    pub packets_received: u64,
    pub dropped_chunks: u64,
    pub session_file: String,
    pub active_clients: usize,
    pub clients: Vec<ClientMetricsSnapshot>,
    pub auth_token: String,
    pub version: &'static str,
}

#[derive(Debug, Deserialize)]
pub struct RangeQueryParams {
    #[serde(alias = "start_s")]
    pub start: Option<f64>,
    #[serde(alias = "end_s")]
    pub end: Option<f64>,
    pub resolution: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct ImportCsvRequest {
    pub name: Option<String>,
    pub csv: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
pub enum PlaybackControlCommand {
    #[serde(rename = "play")]
    Play { rate: Option<f64> },
    #[serde(rename = "pause")]
    Pause,
    #[serde(rename = "seek")]
    Seek { time_s: f64 },
    #[serde(rename = "set_rate")]
    SetRate { rate: f64 },
}

pub fn create_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        .route("/health", get(health_handler))
        .route("/api/status", get(status_handler))
        .route("/ws/live", get(ws_handler))
        .route("/api/sessions", get(list_sessions_handler))
        .route("/api/sessions/:id", get(get_session_handler))
        .route("/api/sessions/:id/range", get(query_range_handler))
        .route("/api/sessions/:id/events", get(query_events_handler))
        .route("/api/sessions/:id/tracked_states", get(query_tracked_states_handler))
        .route("/api/sessions/:id/export.csv", get(export_csv_handler))
        .route("/api/sessions/import_csv", post(import_csv_handler))
        .route("/ws/playback/:id", get(ws_playback_handler))
        .route("/api/tracker/status", get(tracker_status_handler))
        .route("/api/tracker/enable", post(tracker_enable_handler))
        .route("/api/tracker/disable", post(tracker_disable_handler))
        .route("/api/ports", get(list_ports_handler))
        .route("/api/serial/status", get(serial_status_handler))
        .route("/api/serial/connect", post(connect_port_handler))
        .route("/api/serial/disconnect", post(disconnect_port_handler))
        .route("/api/network", get(network_info_handler))
        .route("/api/self_check", get(self_check_handler))
        .route("/api/system/self-check", get(self_check_handler))
        .route("/api/shutdown", post(shutdown_handler))
        .fallback(crate::static_assets::static_asset_handler)
        .layer(DefaultBodyLimit::max(100 * 1024 * 1024))
        .layer(cors)
        .with_state(state)
}

async fn tracker_status_handler(State(state): State<AppState>) -> Json<serde_json::Value> {
    let enabled = state.tracker_enabled.as_ref().map(|b| b.load(Ordering::Relaxed)).unwrap_or(false);
    Json(serde_json::json!({ "enabled": enabled }))
}

async fn tracker_enable_handler(
    connect_info: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let peer_ip = connect_info.map(|ci| ci.0.ip());
    if !crate::auth::is_request_authorized(peer_ip, &headers, &state.auth_token) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "Unauthorized",
                "message": "Enabling tracker requires host authentication"
            })),
        ));
    }
    if let Some(b) = &state.tracker_enabled {
        b.store(true, Ordering::Relaxed);
    }
    Ok(Json(serde_json::json!({ "enabled": true })))
}

async fn tracker_disable_handler(
    connect_info: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let peer_ip = connect_info.map(|ci| ci.0.ip());
    if !crate::auth::is_request_authorized(peer_ip, &headers, &state.auth_token) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "Unauthorized",
                "message": "Disabling tracker requires host authentication"
            })),
        ));
    }
    if let Some(b) = &state.tracker_enabled {
        b.store(false, Ordering::Relaxed);
    }
    Ok(Json(serde_json::json!({ "enabled": false })))
}

async fn list_ports_handler() -> Json<Vec<crate::serial_manager::SerialPortInfo>> {
    Json(crate::serial_manager::SerialManager::list_ports())
}

async fn serial_status_handler(State(state): State<AppState>) -> Json<crate::serial_manager::SerialStatus> {
    if let Some(mgr) = &state.serial_manager {
        Json(mgr.status().await)
    } else {
        Json(crate::serial_manager::SerialStatus {
            connected: state.serial_connected.load(Ordering::Relaxed),
            port_name: None,
            baud_rate: None,
            error_message: None,
        })
    }
}

async fn connect_port_handler(
    connect_info: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    State(state): State<AppState>,
    Json(req): Json<crate::serial_manager::ConnectPortRequest>,
) -> Result<Json<crate::serial_manager::SerialStatus>, (StatusCode, Json<serde_json::Value>)> {
    let peer_ip = connect_info.map(|ci| ci.0.ip());
    if !crate::auth::is_request_authorized(peer_ip, &headers, &state.auth_token) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "Unauthorized",
                "message": "Connecting serial port requires host authentication"
            })),
        ));
    }
    if let Some(mgr) = &state.serial_manager {
        let baud = req.baud_rate.unwrap_or(115200);
        match mgr.connect(&req.port, baud).await {
            Ok(_) => Ok(Json(mgr.status().await)),
            Err(e) => Err((
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "ConnectError",
                    "message": e
                })),
            )),
        }
    } else {
        Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "error": "SerialManagerNotConfigured",
                "message": "Serial manager not configured"
            })),
        ))
    }
}

async fn disconnect_port_handler(
    connect_info: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Result<Json<crate::serial_manager::SerialStatus>, (StatusCode, Json<serde_json::Value>)> {
    let peer_ip = connect_info.map(|ci| ci.0.ip());
    if !crate::auth::is_request_authorized(peer_ip, &headers, &state.auth_token) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "Unauthorized",
                "message": "Disconnecting serial port requires host authentication"
            })),
        ));
    }
    if let Some(mgr) = &state.serial_manager {
        mgr.disconnect().await;
        Ok(Json(mgr.status().await))
    } else {
        state.serial_connected.store(false, Ordering::Relaxed);
        Ok(Json(crate::serial_manager::SerialStatus {
            connected: false,
            port_name: None,
            baud_rate: None,
            error_message: None,
        }))
    }
}

pub fn build_network_info_for_request(
    peer_ip: Option<std::net::IpAddr>,
    headers: &HeaderMap,
    state: &AppState,
) -> crate::sys::NetworkInfo {
    let authorized = crate::auth::is_request_authorized(peer_ip, headers, &state.auth_token);
    let exposed_token = if authorized { state.auth_token.as_str() } else { "" };
    crate::sys::get_network_info(state.server_port, state.is_public, exposed_token)
}

async fn network_info_handler(
    connect_info: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Json<crate::sys::NetworkInfo> {
    let peer_ip = connect_info.map(|ci| ci.0.ip());
    Json(build_network_info_for_request(peer_ip, &headers, &state))
}

async fn self_check_handler(State(state): State<AppState>) -> Json<crate::sys::SelfCheckReport> {
    let client_count = state.broadcaster.client_count().await;
    let sessions_dir = state.session_path.parent().unwrap_or(&*state.db_path);
    let serial_port = if let Some(mgr) = &state.serial_manager {
        mgr.status().await.port_name
    } else {
        None
    };
    let report = crate::sys::run_self_check(
        &state.db_path,
        sessions_dir,
        1000,
        state.serial_connected.load(Ordering::Relaxed),
        serial_port,
        client_count,
    );
    Json(report)
}

async fn shutdown_handler(
    connect_info: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let peer_ip = connect_info.map(|ci| ci.0.ip());
    if !crate::auth::is_request_authorized(peer_ip, &headers, &state.auth_token) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "Unauthorized",
                "message": "Shutdown requires host authentication"
            })),
        ));
    }
    info!("Graceful shutdown requested via API.");
    if let Some(tx) = &state.shutdown_tx {
        let _ = tx.send(());
    }
    Ok(Json(serde_json::json!({ "status": "shutting_down" })))
}

async fn health_handler() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn status_handler(State(state): State<AppState>) -> Json<ApiStatusResponse> {
    let clients = state.broadcaster.client_snapshots().await;
    Json(ApiStatusResponse {
        uptime_s: state.start_time.elapsed().as_secs_f64(),
        serial_connected: state.serial_connected.load(Ordering::Relaxed),
        packets_received: state.packets_received.load(Ordering::Relaxed),
        dropped_chunks: state.metrics.dropped_chunks.load(Ordering::Relaxed),
        session_file: state.session_path.to_string_lossy().to_string(),
        active_clients: clients.len(),
        clients,
        auth_token: (*state.auth_token).clone(),
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn list_sessions_handler(State(state): State<AppState>) -> Result<Json<Vec<SessionRecord>>, StatusCode> {
    let db_path = (*state.db_path).clone();
    tokio::task::spawn_blocking(move || {
        let conn = open_readonly(&db_path).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        list_sessions(&conn).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map(Json)
}

async fn get_session_handler(
    Path(id): Path<String>,
    State(state): State<AppState>,
) -> Result<Json<SessionRecord>, StatusCode> {
    let db_path = (*state.db_path).clone();
    tokio::task::spawn_blocking(move || {
        let conn = open_readonly(&db_path).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        get_session(&conn, &id)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .ok_or(StatusCode::NOT_FOUND)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map(Json)
}

async fn query_range_handler(
    Path(id): Path<String>,
    Query(params): Query<RangeQueryParams>,
    State(state): State<AppState>,
) -> Result<Json<DownsampledRangeResult>, StatusCode> {
    let db_path = (*state.db_path).clone();
    let start_s = params.start.unwrap_or(0.0);
    let end_s = params.end.unwrap_or(3600.0 * 24.0);
    let resolution = params.resolution.unwrap_or(1000);

    tokio::task::spawn_blocking(move || {
        let conn = open_readonly(&db_path).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        query_range_downsampled(&conn, &id, start_s, end_s, resolution)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map(Json)
}

async fn query_events_handler(
    Path(id): Path<String>,
    State(state): State<AppState>,
) -> Result<Json<Vec<EventRecord>>, StatusCode> {
    let db_path = (*state.db_path).clone();
    tokio::task::spawn_blocking(move || {
        let conn = open_readonly(&db_path).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        query_events(&conn, &id).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map(Json)
}

async fn export_csv_handler(
    Path(id): Path<String>,
    State(state): State<AppState>,
) -> Result<Response, StatusCode> {
    let db_path = (*state.db_path).clone();
    let session_id = id.clone();
    let csv_out = tokio::task::spawn_blocking(move || {
        let conn = open_readonly(&db_path).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let mut stmt = conn
            .prepare(
                "SELECT seq, time_s, computed_altitude, vel_z, accel_z, pressure, temperature, lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
                 FROM packets
                 WHERE session_id = ?1
                 ORDER BY seq ASC",
            )
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

        let mut out = String::from("seq,time_s,altitude,vel_z,accel_z,pressure,temperature,lat,lon,gps_fix,imu_accel_x,imu_accel_y,imu_accel_z\n");
        let rows = stmt
            .query_map([&session_id], |row| {
                Ok(format!(
                    "{},{},{},{},{},{},{},{},{},{},{},{},{}\n",
                    row.get::<_, u64>(0)?,
                    row.get::<_, f64>(1)?,
                    row.get::<_, f32>(2)?,
                    row.get::<_, f32>(3)?,
                    row.get::<_, f32>(4)?,
                    row.get::<_, f32>(5)?,
                    row.get::<_, f32>(6)?,
                    row.get::<_, f64>(7)?,
                    row.get::<_, f64>(8)?,
                    row.get::<_, u8>(9)?,
                    row.get::<_, f32>(10)?,
                    row.get::<_, f32>(11)?,
                    row.get::<_, f32>(12)?
                ))
            })
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

        for r in rows {
            let line = r.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            out.push_str(&line);
        }
        Ok::<String, StatusCode>(out)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)??;

    let filename = format!("session-{}.csv", id);
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/csv"));
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", filename))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
    );

    Ok((StatusCode::OK, headers, csv_out).into_response())
}

async fn import_csv_handler(
    State(state): State<AppState>,
    Json(payload): Json<ImportCsvRequest>,
) -> Result<Json<SessionRecord>, (StatusCode, String)> {
    let db_path = (*state.db_path).clone();
    let name = payload.name.unwrap_or_else(|| "Imported CSV Flight".into());
    let csv = payload.csv;

    tokio::task::spawn_blocking(move || {
        let mut conn = rusqlite::Connection::open(&db_path)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        crate::db::init_db(&conn).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

        crate::db::import_csv_to_session(&mut conn, &name, &csv)
            .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map(Json)
}

async fn query_tracked_states_handler(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(params): Query<RangeQueryParams>,
) -> Result<Json<Vec<crate::tracker::TrackedState>>, StatusCode> {
    let conn = open_readonly(&*state.db_path).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let states = crate::db::query_tracked_states(&conn, &id, params.start, params.end)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(states))
}

async fn ws_handler(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> Response {
    if !crate::auth::is_valid_websocket_origin(&headers) {
        return (StatusCode::FORBIDDEN, "Invalid Origin").into_response();
    }
    ws.on_upgrade(move |socket| handle_socket(socket, state)).into_response()
}

async fn handle_socket(socket: WebSocket, state: AppState) {
    let client_state = state.broadcaster.register_client().await;
    let client_id = client_state.id;
    let stall_timeout = state.broadcaster.stall_timeout();

    let (mut ws_sender, mut ws_receiver) = socket.split();

    let client_state_clone = Arc::clone(&client_state);
    let mut writer_task = tokio::spawn(async move {
        loop {
            client_state_clone.notify.notified().await;
            let pending_msgs = client_state_clone.pop_all();

            for msg in pending_msgs {
                match tokio::time::timeout(stall_timeout, ws_sender.send(msg)).await {
                    Ok(Ok(())) => {
                        client_state_clone.sent_frames.fetch_add(1, Ordering::Relaxed);
                    }
                    Ok(Err(e)) => {
                        warn!("WebSocket send error for client #{}: {:?}. Disconnecting.", client_id, e);
                        return;
                    }
                    Err(_) => {
                        error!(
                            "STALL TIMEOUT: WebSocket client #{} stalled for {:?}! Forcefully disconnecting.",
                            client_id, stall_timeout
                        );
                        let _ = tokio::time::timeout(Duration::from_millis(500), ws_sender.close()).await;
                        return;
                    }
                }
            }
        }
    });

    let mut reader_task = tokio::spawn(async move {
        while let Some(msg) = ws_receiver.next().await {
            match msg {
                Ok(Message::Close(_)) => break,
                Ok(Message::Ping(_)) => {},
                Err(e) => {
                    debug!("WebSocket read error for client #{}: {:?}", client_id, e);
                    break;
                }
                _ => {}
            }
        }
    });

    tokio::select! {
        _ = (&mut writer_task) => {
            reader_task.abort();
        }
        _ = (&mut reader_task) => {
            writer_task.abort();
        }
    }

    state.broadcaster.unregister_client(client_id).await;
}

// ─── PLAYBACK WEBSOCKET HANDLER (0.25x to 8x with Seek) ─────────────

async fn ws_playback_handler(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    Path(id): Path<String>,
    State(state): State<AppState>,
) -> Response {
    if !crate::auth::is_valid_websocket_origin(&headers) {
        return (StatusCode::FORBIDDEN, "Invalid Origin").into_response();
    }
    ws.on_upgrade(move |socket| handle_playback_socket(socket, id, state)).into_response()
}

fn fetch_playback_batch_with_conn(
    conn: &rusqlite::Connection,
    session_id: &str,
    current_seek_t: f64,
    current_seek_seq: u64,
    limit: usize,
) -> rusqlite::Result<Vec<(u64, u64, u64, bool, u32, crate::telemetry::StandardFlightTelemetry)>> {
    let mut stmt = conn.prepare_cached(
        "SELECT seq, onboard_ts, host_monotonic_ns, host_wall_clock_ns, is_plausible, plausibility_flags,
                time_s, bitmask, pressure, temperature, computed_altitude, vel_x, vel_y, vel_z,
                accel_x, accel_y, accel_z, gyro_x, gyro_y, gyro_z, position_x, position_y, position_z,
                lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
         FROM packets
         WHERE session_id = ?1 AND ((time_s > ?2) OR (time_s = ?2 AND seq >= ?3))
         ORDER BY time_s ASC, seq ASC
         LIMIT ?4"
    )?;

    let rows = stmt.query_map(params![session_id, current_seek_t, current_seek_seq, limit as i64], |r| {
        let p = crate::telemetry::StandardFlightTelemetry {
            timestamp: r.get(1)?,
            time_s: r.get(6)?,
            bitmask: r.get(7)?,
            pressure: r.get(8)?,
            temperature: r.get(9)?,
            imu_accel_x: r.get(26)?,
            imu_accel_y: r.get(27)?,
            imu_accel_z: r.get(28)?,
            accel_x: r.get(14)?,
            accel_y: r.get(15)?,
            accel_z: r.get(16)?,
            computed_altitude: r.get(10)?,
            gps_lat: (r.get::<_, f64>(23)? * 1e7) as i32,
            gps_lon: (r.get::<_, f64>(24)? * 1e7) as i32,
            lat: r.get(23)?,
            lon: r.get(24)?,
            gps_fix: r.get(25)?,
            vel_x: r.get(11)?,
            vel_y: r.get(12)?,
            vel_z: r.get(13)?,
            position_x: r.get(20)?,
            position_y: r.get(21)?,
            position_z: r.get(22)?,
            gyro_x: r.get(17)?,
            gyro_y: r.get(18)?,
            gyro_z: r.get(19)?,
        };
        Ok((
            r.get::<_, u64>(0)?,
            r.get::<_, u64>(2)?,
            r.get::<_, u64>(3)?,
            r.get::<_, i32>(4)? != 0,
            r.get::<_, u32>(5)?,
            p,
        ))
    })?;

    let mut result = Vec::new();
    for row in rows {
        result.push(row?);
    }
    Ok(result)
}

pub fn fetch_playback_batch(
    db_path: &std::path::Path,
    session_id: &str,
    current_seek_t: f64,
    current_seek_seq: u64,
    limit: usize,
) -> rusqlite::Result<Vec<(u64, u64, u64, bool, u32, crate::telemetry::StandardFlightTelemetry)>> {
    let conn = open_readonly(db_path)?;
    fetch_playback_batch_with_conn(&conn, session_id, current_seek_t, current_seek_seq, limit)
}

async fn handle_playback_socket(socket: WebSocket, session_id: String, state: AppState) {
    let (mut ws_sender, mut ws_receiver) = socket.split();

    let db_path = (*state.db_path).clone();
    let session = {
        let conn = match open_readonly(&db_path) {
            Ok(c) => c,
            Err(_) => return,
        };
        match get_session(&conn, &session_id) {
            Ok(Some(s)) => s,
            _ => return,
        }
    };

    let start_time = session.start_time_s.unwrap_or(0.0);
    let end_time = session.end_time_s.unwrap_or(start_time + 100.0);
    let packet_count = session.packet_count;

    let (cmd_tx, cmd_rx) = flume::unbounded::<PlaybackControlCommand>();

    // Task 1: Receive incoming control commands (play, pause, seek, set_rate)
    let mut reader_task = tokio::spawn(async move {
        while let Some(msg) = ws_receiver.next().await {
            if let Ok(Message::Text(txt)) = msg {
                match serde_json::from_str::<PlaybackControlCommand>(&txt) {
                    Ok(cmd) => {
                        if cmd_tx.send_async(cmd).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        debug!("Failed to parse playback cmd: {} err={}", txt, e);
                    }
                }
            }
        }
    });

    let sid = session_id.clone();
    // Task 2: Playback Stream Engine
    let mut playback_task = tokio::spawn(async move {
        let mut is_playing = false;
        let mut rate = 1.0f64;
        let mut current_seek_t = start_time;
        let mut current_seek_seq = 0u64;
        let mut conn_opt = open_readonly(&db_path).ok();
        let mut tracker = crate::tracker::DirectTracker::new();

        loop {
            while let Ok(cmd) = cmd_rx.try_recv() {
                match cmd {
                    PlaybackControlCommand::Play { rate: r } => {
                        is_playing = true;
                        if let Some(new_r) = r {
                            rate = new_r.clamp(0.25, 8.0);
                        }
                    }
                    PlaybackControlCommand::Pause => {
                        is_playing = false;
                    }
                    PlaybackControlCommand::Seek { time_s } => {
                        current_seek_t = time_s.clamp(start_time, end_time);
                        current_seek_seq = 0;
                        tracker = crate::tracker::DirectTracker::new();
                    }
                    PlaybackControlCommand::SetRate { rate: r } => {
                        rate = r.clamp(0.25, 8.0);
                    }
                }
            }

            if !is_playing {
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }

            let (ret_conn, rows) = {
                let db_p = db_path.clone();
                let s_id = sid.clone();
                let seek_t = current_seek_t;
                let seek_seq = current_seek_seq;
                let c_in = conn_opt;
                tokio::task::spawn_blocking(move || {
                    let c = match c_in {
                        Some(c) => c,
                        None => match open_readonly(&db_p) {
                            Ok(c) => c,
                            Err(_) => return (None, Vec::new()),
                        },
                    };
                    let res = fetch_playback_batch_with_conn(&c, &s_id, seek_t, seek_seq, 50).unwrap_or_default();
                    (Some(c), res)
                })
                .await
                .unwrap_or((None, Vec::new()))
            };
            conn_opt = ret_conn;

            if rows.is_empty() {
                is_playing = false;
                let end_status = ServerWireMessage::Status {
                    packets_received: packet_count,
                    active_clients: 1,
                    uptime_s: end_time - start_time,
                    dropped_chunks: 0,
                    session_file: sid.clone(),
                };
                if let Ok(json) = serde_json::to_string(&end_status) {
                    let _ = ws_sender.send(Message::Text(json)).await;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }

            let mut prev_t = current_seek_t;
            for (seq, host_mono, host_wall, plausible, p_flags, telem) in rows {
                if let Ok(cmd) = cmd_rx.try_recv() {
                    match cmd {
                        PlaybackControlCommand::Play { rate: r } => {
                            is_playing = true;
                            if let Some(new_r) = r { rate = new_r.clamp(0.25, 8.0); }
                        }
                        PlaybackControlCommand::Pause => { is_playing = false; break; }
                        PlaybackControlCommand::Seek { time_s } => {
                            current_seek_t = time_s.clamp(start_time, end_time);
                            current_seek_seq = 0;
                            tracker = crate::tracker::DirectTracker::new();
                            break;
                        }
                        PlaybackControlCommand::SetRate { rate: r } => {
                            rate = r.clamp(0.25, 8.0);
                        }
                    }
                }

                let dt = (telem.time_s - prev_t).max(0.0);
                prev_t = telem.time_s;
                current_seek_t = telem.time_s;
                current_seek_seq = seq + 1;

                if dt > 0.0 && dt < 2.0 {
                    let sleep_ms = ((dt / rate) * 1000.0) as u64;
                    if sleep_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
                    }
                }

                let msg = ServerWireMessage::Telemetry {
                    seq,
                    recv_monotonic_ns: host_mono,
                    recv_wall_clock_ns: host_wall,
                    is_plausible: plausible,
                    plausibility_flags: p_flags,
                    payload: telem.clone(),
                };

                if let Ok(txt) = serde_json::to_string(&msg) {
                    if ws_sender.send(Message::Text(txt)).await.is_err() {
                        return;
                    }
                }

                let tracked_state = tracker.process_packet(telem);
                let tracked_msg = ServerWireMessage::TrackedState {
                    seq: tracked_state.seq,
                    payload: tracked_state,
                };
                if let Ok(tracked_txt) = serde_json::to_string(&tracked_msg) {
                    if ws_sender.send(Message::Text(tracked_txt)).await.is_err() {
                        return;
                    }
                }
            }
        }
    });

    tokio::select! {
        _ = (&mut reader_task) => {
            playback_task.abort();
        }
        _ = (&mut playback_task) => {
            reader_task.abort();
        }
    }
}

pub async fn bind_listener_with_retry(
    bind_ip: std::net::IpAddr,
    start_port: u16,
    auto_pick: bool,
) -> Result<tokio::net::TcpListener, Box<dyn std::error::Error>> {
    let mut port = start_port;
    let max_port = if auto_pick { start_port + 20 } else { start_port };

    loop {
        let addr = SocketAddr::new(bind_ip, port);
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                if port != start_port {
                    info!("Port {} was in use; automatically bound to port {}", start_port, port);
                }
                return Ok(listener);
            }
            Err(e) => {
                if auto_pick && port < max_port {
                    warn!("Port {} unavailable ({:?}), trying next port {}...", port, e.kind(), port + 1);
                    port += 1;
                } else {
                    return Err(Box::new(std::io::Error::new(
                        e.kind(),
                        format!("Failed to bind to {}: {}", addr, e),
                    )));
                }
            }
        }
    }
}

pub async fn start_server_with_listener(
    listener: tokio::net::TcpListener,
    state: AppState,
) -> Result<(SocketAddr, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
    let local_addr = listener.local_addr()?;
    let router = create_router(state);
    info!("Axum Telemetry Server listening on http://{}", local_addr);

    let handle = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await {
            error!("Server error: {:?}", e);
        }
    });

    Ok((local_addr, handle))
}

pub async fn start_server(
    config: ServerConfig,
    state: AppState,
) -> Result<(SocketAddr, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
    let listener = tokio::net::TcpListener::bind(config.bind_addr).await?;
    start_server_with_listener(listener, state).await
}
