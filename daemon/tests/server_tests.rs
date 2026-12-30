use daemon::broadcaster::{Broadcaster, ServerWireMessage};
use daemon::server::{start_server, AppState, ServerConfig};
use daemon::streaming_parser::StreamingParser;
use futures_util::StreamExt;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

async fn setup_test_server(queue_capacity: usize, stall_timeout: Duration) -> (SocketAddr, Broadcaster) {
    let broadcaster = Broadcaster::new(queue_capacity, stall_timeout);
    let app_state = AppState {
        broadcaster: broadcaster.clone(),
        start_time: Instant::now(),
        session_path: Arc::new(PathBuf::from("/tmp/test_session.bin")),
        packets_received: Arc::new(AtomicU64::new(42)),
        metrics: Arc::new(daemon::raw_logger::RawLoggerMetrics::new()),
        serial_connected: Arc::new(AtomicBool::new(true)),
        db_path: Arc::new(PathBuf::from("/tmp/test_telemetry.db")),
        tracker_enabled: None,
        auth_token: Arc::new("test-token".into()),
        serial_manager: None,
        server_port: 3000,
        is_public: false,
        shutdown_tx: None,
    };

    let server_config = ServerConfig {
        bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)), // dynamic OS port
        client_queue_capacity: queue_capacity,
        stall_timeout,
    };

    let (addr, _) = start_server(server_config, app_state).await.expect("Start test server");
    (addr, broadcaster)
}

#[tokio::test]
async fn test_health_and_status_endpoints() {
    let (addr, _) = setup_test_server(64, Duration::from_secs(5)).await;

    // Test /health
    let client = reqwest_or_hyper(addr, "/health").await;
    assert!(client.contains("\"status\":\"ok\""), "Health check failed: {}", client);

    // Test /api/status
    let status_json = reqwest_or_hyper(addr, "/api/status").await;
    assert!(status_json.contains("\"packets_received\":42"), "Status JSON failed: {}", status_json);
    assert!(status_json.contains("\"active_clients\":0"), "Status active_clients failed: {}", status_json);
}

// Simple raw HTTP GET helper without pulling in reqwest crate
async fn reqwest_or_hyper(addr: SocketAddr, path: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    let mut stream = TcpStream::connect(addr).await.expect("Connect TCP");
    let req = format!("GET {} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n", path);
    stream.write_all(req.as_bytes()).await.expect("Write HTTP req");

    let mut resp = String::new();
    stream.read_to_string(&mut resp).await.expect("Read HTTP resp");
    resp
}

#[tokio::test]
async fn test_websocket_live_stream_single_client() {
    let (addr, broadcaster) = setup_test_server(64, Duration::from_secs(5)).await;
    let ws_url = format!("ws://{}/ws/live", addr);

    let (ws_stream, _) = connect_async(&ws_url).await.expect("Connect to WS");
    let (_write, mut read) = ws_stream.split();

    // Verify client appears in active client count
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(broadcaster.client_count().await, 1);

    // Broadcast 5 telemetry frames
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let clean_data = std::fs::read(&bin_path).expect("Read flight_clean.bin");

    let mut parser = StreamingParser::new();
    let frames = parser.feed(&clean_data[..86 * 5], 1_000, 2_000);
    assert_eq!(frames.len(), 5);

    for frame in &frames {
        broadcaster.broadcast_telemetry(frame).await;
    }

    // Read 5 frames from WS client
    for i in 0..5 {
        let msg = tokio::time::timeout(Duration::from_secs(2), read.next())
            .await
            .expect("Timeout waiting for WS message")
            .expect("Stream ended")
            .expect("WS error");

        match msg {
            Message::Text(text) => {
                let parsed: ServerWireMessage = serde_json::from_str(&text).expect("Parse ServerWireMessage");
                match parsed {
                    ServerWireMessage::Telemetry { seq, payload, .. } => {
                        assert_eq!(seq, (i + 1) as u64);
                        assert_eq!(payload.timestamp, frames[i].telemetry.timestamp);
                    }
                    other => panic!("Unexpected wire message: {:?}", other),
                }
            }
            other => panic!("Expected text message, got {:?}", other),
        }
    }

    println!("✓ Single-client live WebSocket stream verified: 5 frames received and validated.");
}

#[tokio::test]
async fn test_client_queue_drop_oldest_policy() {
    use axum::extract::ws::Message as AxumMessage;
    use daemon::broadcaster::ClientQueueState;
    use std::sync::atomic::Ordering;

    let queue_capacity = 10;
    let client_queue = ClientQueueState::new(1, queue_capacity);

    // Push 50 messages
    for i in 0..50 {
        let msg = AxumMessage::Text(format!("msg_{}", i));
        client_queue.push_drop_oldest(msg);
    }

    assert_eq!(
        client_queue.dropped_frames.load(Ordering::Relaxed),
        40,
        "Must have dropped exactly 40 frames out of 50 with queue capacity 10"
    );

    let remaining = client_queue.pop_all();
    assert_eq!(remaining.len(), queue_capacity, "Queue must contain 10 messages");

    // Verify drop-oldest: messages remaining must be 40..50 (the newest ones)
    for (idx, msg) in remaining.into_iter().enumerate() {
        if let AxumMessage::Text(txt) = msg {
            assert_eq!(txt, format!("msg_{}", 40 + idx));
        } else {
            panic!("Expected text message");
        }
    }
    println!("✓ Bounded drop-oldest queue policy verified: kept newest 10, dropped oldest 40.");
}

#[tokio::test]
async fn test_three_clients_one_throttled_isolation() {
    // Capacity = 10 packets to trigger queue overflow on throttled client
    let (addr, broadcaster) = setup_test_server(10, Duration::from_secs(5)).await;
    let ws_url = format!("ws://{}/ws/live", addr);

    // Connect 3 clients
    let (c1_stream, _) = connect_async(&ws_url).await.expect("Connect c1");
    let (c2_stream, _) = connect_async(&ws_url).await.expect("Connect c2");
    let (c3_stream, _) = connect_async(&ws_url).await.expect("Connect c3 (throttled)");

    let (_c1_tx, mut c1_rx) = c1_stream.split();
    let (_c2_tx, mut c2_rx) = c2_stream.split();
    let (_c3_tx, mut c3_rx) = c3_stream.split();

    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(broadcaster.client_count().await, 3);

    let total_packets = 200;

    // Fast readers tasks for Client 1 and Client 2 (drain continuously)
    let c1_task = tokio::spawn(async move {
        let mut count = 0;
        while count < total_packets {
            if let Ok(Some(Ok(Message::Text(_)))) = tokio::time::timeout(Duration::from_secs(5), c1_rx.next()).await {
                count += 1;
            } else {
                break;
            }
        }
        count
    });

    let c2_task = tokio::spawn(async move {
        let mut count = 0;
        while count < total_packets {
            if let Ok(Some(Ok(Message::Text(_)))) = tokio::time::timeout(Duration::from_secs(5), c2_rx.next()).await {
                count += 1;
            } else {
                break;
            }
        }
        count
    });

    // Throttled reader task for Client 3: simulated slow connection (reads 1 packet every 100 ms)
    // Runs until stopped via cancellation token/flag
    let stop_c3 = Arc::new(AtomicBool::new(false));
    let stop_c3_clone = Arc::clone(&stop_c3);
    let c3_task = tokio::spawn(async move {
        let mut count = 0;
        while !stop_c3_clone.load(Ordering::Relaxed) {
            if let Ok(Some(Ok(Message::Text(_)))) = tokio::time::timeout(Duration::from_millis(150), c3_rx.next()).await {
                count += 1;
                tokio::time::sleep(Duration::from_millis(50)).await; // throttled link
            }
        }
        count
    });

    // Broadcast frames rapidly
    let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    let bin_path = fixture_dir.join("flight_clean.bin");
    let clean_data = std::fs::read(&bin_path).expect("Read flight_clean.bin");
    let mut parser = StreamingParser::new();
    let frame_template = parser.feed(&clean_data[..86], 100, 200).remove(0);

    for i in 1..=total_packets {
        let mut f = frame_template.clone();
        f.seq = i as u64;
        broadcaster.broadcast_telemetry(&f).await;
        tokio::time::sleep(Duration::from_millis(1)).await; // 1000 Hz broadcast
    }

    let c1_received = c1_task.await.expect("c1 task");
    let c2_received = c2_task.await.expect("c2 task");

    // Clients 1 and 2 MUST be completely unaffected by Client 3's throttling!
    assert_eq!(
        c1_received, total_packets,
        "Client 1 must receive all {} packets despite Client 3 being throttled! Received: {}",
        total_packets, c1_received
    );
    assert_eq!(
        c2_received, total_packets,
        "Client 2 must receive all {} packets despite Client 3 being throttled! Received: {}",
        total_packets, c2_received
    );

    // Inspect snapshots while Client 3 is still connected and throttled
    let snapshots = broadcaster.client_snapshots().await;
    let c3_snapshot = snapshots.iter().find(|s| s.client_id == 3).or_else(|| snapshots.iter().find(|s| s.dropped_frames > 0));
    assert!(c3_snapshot.is_some(), "Snapshot must contain client");
    let snap = c3_snapshot.unwrap();

    // Stop Client 3
    stop_c3.store(true, Ordering::Relaxed);
    let _ = c3_task.await;

    println!(
        "✓ Three-client isolation verified: C1 received {}/{}, C2 received {}/{}, C3 lag queue dropped: {} frames.",
        c1_received, total_packets, c2_received, total_packets, snap.dropped_frames
    );
}

#[tokio::test]
async fn test_client_poisoned_mutex_resilience() {
    use daemon::broadcaster::ClientQueueState;
    use axum::extract::ws::Message;

    let client_state = ClientQueueState::new(99, 10);

    // Intentionally poison the mutex
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = client_state.queue.lock().unwrap();
        panic!("Simulated worker panic while holding queue lock!");
    }));

    // Calling push_drop_oldest MUST NOT panic!
    client_state.push_drop_oldest(Message::Text("resilience_test".into()));

    // Calling pop_all MUST NOT panic!
    let msgs = client_state.pop_all();
    assert_eq!(msgs.len(), 1, "Must recover message from poisoned mutex");

    // Calling snapshot MUST NOT panic!
    let snap = client_state.snapshot();
    assert_eq!(snap.client_id, 99);
}

#[tokio::test]
async fn test_stall_timeout_forceful_disconnect() {
    // Set stall timeout to 50ms and capacity to 256
    let (addr, broadcaster) = setup_test_server(256, Duration::from_millis(50)).await;
    let ws_url = format!("ws://{}/ws/live", addr);

    let (ws_stream, _) = connect_async(&ws_url).await.expect("Connect WebSocket");
    assert_eq!(broadcaster.client_count().await, 1);

    // Flood with enough data to overflow OS TCP socket buffer (100 * 64KB = 6.4 MB)
    let large_payload = ServerWireMessage::Error {
        message: "X".repeat(64 * 1024),
    };

    let mut disconnected = false;
    for _ in 0..100 {
        broadcaster.broadcast_message(&large_payload).await;
        tokio::time::sleep(Duration::from_millis(10)).await;
        if broadcaster.client_count().await == 0 {
            disconnected = true;
            break;
        }
    }

    // Allow time for stall timeout to fire if still pending
    if !disconnected {
        for _ in 0..20 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if broadcaster.client_count().await == 0 {
                disconnected = true;
                break;
            }
        }
    }

    assert!(disconnected, "Client must be forcefully unregistered after stall timeout without hanging on close()");
    drop(ws_stream);
}

async fn setup_test_server_with_db(db_path: PathBuf) -> (SocketAddr, Broadcaster) {
    let broadcaster = Broadcaster::new(64, Duration::from_secs(5));
    let app_state = AppState {
        broadcaster: broadcaster.clone(),
        start_time: Instant::now(),
        session_path: Arc::new(PathBuf::from("/tmp/test_session.bin")),
        packets_received: Arc::new(AtomicU64::new(42)),
        metrics: Arc::new(daemon::raw_logger::RawLoggerMetrics::new()),
        serial_connected: Arc::new(AtomicBool::new(true)),
        db_path: Arc::new(db_path),
        tracker_enabled: None,
        auth_token: Arc::new("test-token".into()),
        serial_manager: None,
        server_port: 3000,
        is_public: false,
        shutdown_tx: None,
    };

    let server_config = ServerConfig {
        bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        client_queue_capacity: 64,
        stall_timeout: Duration::from_secs(5),
    };

    let (addr, _) = start_server(server_config, app_state).await.expect("Start test server");
    (addr, broadcaster)
}

#[tokio::test]
async fn test_range_query_parameter_aliases() {
    let mut temp_db = std::env::temp_dir();
    temp_db.push(format!("test_range_{}.db", rand::random::<u32>()));
    let conn = daemon::db::open_or_create_db(&temp_db).expect("Create db");

    let session_id = "range_alias_session";
    conn.execute(
        "INSERT INTO sessions (session_id, name, created_at, schema_hash, raw_log_path, status, packet_count, start_time_s, end_time_s)
         VALUES (?1, 'Range Session', '2026-10-14T00:00:00Z', 'hash', 'none', 'CLOSED', 10, 0.0, 10.0)",
        rusqlite::params![session_id],
    ).expect("Insert session");

    for seq in 0..10 {
        let t = seq as f64;
        conn.execute(
            "INSERT INTO packets (
                session_id, seq, onboard_ts, host_monotonic_ns, host_wall_clock_ns,
                is_plausible, plausibility_flags, time_s, bitmask, pressure, temperature,
                computed_altitude, vel_x, vel_y, vel_z, accel_x, accel_y, accel_z,
                gyro_x, gyro_y, gyro_z, position_x, position_y, position_z,
                lat, lon, gps_fix, imu_accel_x, imu_accel_y, imu_accel_z
            ) VALUES (
                ?1, ?2, 0, 0, 0, 1, 0, ?3, 0, 101325.0, 25.0,
                100.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.8,
                0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
                0.0, 0.0, 3, 0.0, 0.0, 0.0
            )",
            rusqlite::params![session_id, seq, t],
        ).expect("Insert packet");
    }

    let (addr, _) = setup_test_server_with_db(temp_db.clone()).await;

    // Send query using start_s and end_s aliases
    let resp = reqwest_or_hyper(addr, &format!("/api/sessions/{}/range?start_s=2.0&end_s=5.0&resolution=100", session_id)).await;
    assert!(resp.contains("\"start_s\":2.0"), "Must respect start_s alias parameter: {}", resp);
    assert!(resp.contains("\"end_s\":5.0"), "Must respect end_s alias parameter: {}", resp);

    let _ = std::fs::remove_file(temp_db);
}

#[tokio::test]
async fn test_playback_disconnect_task_cleanup() {
    let mut temp_db = std::env::temp_dir();
    temp_db.push(format!("test_playback_clean_{}.db", rand::random::<u32>()));
    let conn = daemon::db::open_or_create_db(&temp_db).expect("Create db");

    let session_id = "playback_clean_session";
    conn.execute(
        "INSERT INTO sessions (session_id, name, created_at, schema_hash, raw_log_path, status, packet_count, start_time_s, end_time_s)
         VALUES (?1, 'Playback Session', '2026-10-14T00:00:00Z', 'hash', 'none', 'CLOSED', 5, 0.0, 5.0)",
        rusqlite::params![session_id],
    ).expect("Insert session");

    let (addr, _) = setup_test_server_with_db(temp_db.clone()).await;

    let ws_url = format!("ws://{}/ws/playback/{}", addr, session_id);
    let (mut ws_stream, _) = connect_async(&ws_url).await.expect("Connect WebSocket");

    // Send pause command so the task enters the infinite 50ms polling loop
    let pause_cmd = serde_json::json!({ "type": "pause" });
    use futures_util::SinkExt;
    ws_stream.send(Message::Text(pause_cmd.to_string())).await.expect("Send pause");

    // Close the client connection abruptly
    drop(ws_stream);

    // Sleep 150 ms: reader_task completes and triggers playback_task.abort() via tokio::select!
    tokio::time::sleep(Duration::from_millis(150)).await;

    let _ = std::fs::remove_file(temp_db);
}

#[tokio::test]
async fn test_tracker_toggle_endpoints() {
    let broadcaster = Broadcaster::new(64, Duration::from_secs(5));
    let tracker_enabled = Arc::new(AtomicBool::new(true));

    let app_state = AppState {
        broadcaster: broadcaster.clone(),
        start_time: Instant::now(),
        session_path: Arc::new(PathBuf::from("/tmp/test_tracker.bin")),
        packets_received: Arc::new(AtomicU64::new(0)),
        metrics: Arc::new(daemon::raw_logger::RawLoggerMetrics::new()),
        serial_connected: Arc::new(AtomicBool::new(true)),
        db_path: Arc::new(PathBuf::from("/tmp/test_tracker.db")),
        tracker_enabled: Some(Arc::clone(&tracker_enabled)),
        auth_token: Arc::new("test-token".into()),
        serial_manager: None,
        server_port: 3000,
        is_public: false,
        shutdown_tx: None,
    };

    let server_config = ServerConfig {
        bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        client_queue_capacity: 64,
        stall_timeout: Duration::from_secs(5),
    };

    let (addr, _task) = daemon::server::start_server(server_config, app_state).await.expect("Start server");

    // 1. Initial status -> true
    let resp = reqwest_or_hyper(addr, "/api/tracker/status").await;
    assert!(resp.contains("\"enabled\":true"));

    // 2. Disable tracker -> false
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    let mut stream = TcpStream::connect(addr).await.expect("Connect TCP");
    let req = "POST /api/tracker/disable HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    stream.write_all(req.as_bytes()).await.expect("Write req");
    let mut resp = String::new();
    stream.read_to_string(&mut resp).await.expect("Read resp");
    assert!(resp.contains("\"enabled\":false"));
    assert_eq!(tracker_enabled.load(Ordering::Relaxed), false);

    // 3. Re-enable tracker -> true
    let mut stream = TcpStream::connect(addr).await.expect("Connect TCP");
    let req = "POST /api/tracker/enable HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    stream.write_all(req.as_bytes()).await.expect("Write req");
    let mut resp = String::new();
    stream.read_to_string(&mut resp).await.expect("Read resp");
    assert!(resp.contains("\"enabled\":true"));
    assert_eq!(tracker_enabled.load(Ordering::Relaxed), true);
}

#[tokio::test]
async fn test_network_and_self_check_endpoints() {
    let (addr, _) = setup_test_server(64, Duration::from_secs(5)).await;

    // Test /api/network from loopback (authorized: token visible)
    let net_resp = reqwest_or_hyper(addr, "/api/network").await;
    assert!(net_resp.contains("\"host_urls\":"), "Network response should contain host_urls: {}", net_resp);
    assert!(net_resp.contains("\"lan_ips\":"), "Network response should contain lan_ips: {}", net_resp);
    assert!(net_resp.contains("\"primary_url\":"), "Network response should contain primary_url: {}", net_resp);
    assert!(net_resp.contains("\"auth_token\":\"test-token\""), "Loopback /api/network should contain auth_token: {}", net_resp);
    assert!(net_resp.contains("\"qr_svg\":"), "Network response should contain qr_svg");

    // Test /api/system/self-check
    let check_resp = reqwest_or_hyper(addr, "/api/system/self-check").await;
    assert!(check_resp.contains("\"all_ok\":"), "Self-check should contain all_ok: {}", check_resp);
    assert!(check_resp.contains("\"disk_space_bytes\":"), "Self-check should contain disk_space_bytes: {}", check_resp);
    assert!(check_resp.contains("\"db_writable\":"), "Self-check should contain db_writable: {}", check_resp);
}

#[tokio::test]
async fn test_network_endpoint_redacts_token_for_remote_guests() {
    use axum::http::{HeaderMap, HeaderValue};
    use std::net::{IpAddr, Ipv4Addr};

    let broadcaster = Broadcaster::new(64, Duration::from_secs(5));
    let app_state = AppState {
        broadcaster,
        start_time: Instant::now(),
        session_path: Arc::new(PathBuf::from("/tmp/test_net_auth.bin")),
        packets_received: Arc::new(AtomicU64::new(0)),
        metrics: Arc::new(daemon::raw_logger::RawLoggerMetrics::new()),
        serial_connected: Arc::new(AtomicBool::new(false)),
        db_path: Arc::new(PathBuf::from("/tmp/test_net_auth.db")),
        tracker_enabled: None,
        auth_token: Arc::new("secret-op-token".into()),
        serial_manager: None,
        server_port: 3000,
        is_public: true,
        shutdown_tx: None,
    };

    let remote_ip = Some(IpAddr::V4(Ipv4Addr::new(192, 168, 137, 42)));

    // 1. Unauthenticated remote guest (even with Host: localhost spoof) gets redacted token
    let mut guest_headers = HeaderMap::new();
    guest_headers.insert("host", HeaderValue::from_static("localhost:3000"));
    let guest_info = daemon::server::build_network_info_for_request(remote_ip, &guest_headers, &app_state);
    assert_eq!(guest_info.auth_token, "", "Remote guest must receive redacted auth_token");
    assert!(!guest_info.qr_svg.is_empty(), "QR SVG must still be returned for guests");

    // 2. Authenticated remote operator with X-TMIT-Token gets the token
    let mut op_headers = HeaderMap::new();
    op_headers.insert("x-tmit-token", HeaderValue::from_static("secret-op-token"));
    let op_info = daemon::server::build_network_info_for_request(remote_ip, &op_headers, &app_state);
    assert_eq!(op_info.auth_token, "secret-op-token", "Authenticated remote operator should receive auth_token");
}



