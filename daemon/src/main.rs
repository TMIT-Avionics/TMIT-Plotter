use daemon::broadcaster::Broadcaster;
use daemon::config::{AppConfig, DEFAULT_CONFIG_FILENAME};
use daemon::db::{open_or_create_db, DbWriter, DbWriterConfig, SessionRecord};
use daemon::fanout::TelemetryFanout;
use daemon::raw_logger::{RawChunk, RawLogger, RawLoggerConfig};
use daemon::rebuild::rebuild_from_bin;
use daemon::recovery::run_startup_crash_recovery;
use daemon::serial_manager::SerialManager;
use daemon::server::{bind_listener_with_retry, start_server_with_listener, AppState};
use daemon::static_assets::EmbeddedAssets;
use daemon::streaming_parser::StreamingParser;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::{error, info};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();

    // 1. Version Flag Check
    if args.iter().any(|a| a == "--version" || a == "-V" || a == "-v") {
        println!("tmit v{}", VERSION);
        return Ok(());
    }

    let is_headless = args.iter().any(|a| a == "--headless");
    let is_check = args.iter().any(|a| a == "--check");

    // Initialize structured logging (stderr)
    tracing_subscriber::fmt::init();

    // 2. Discover / Load Configuration File (tmit.toml)
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));

    let config_path = args
        .iter()
        .position(|a| a == "--config" || a == "-c")
        .and_then(|idx| args.get(idx + 1))
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let in_exe_dir = exe_dir.join(DEFAULT_CONFIG_FILENAME);
            if in_exe_dir.exists() {
                in_exe_dir
            } else {
                PathBuf::from(DEFAULT_CONFIG_FILENAME)
            }
        });

    let (mut config, was_created) = AppConfig::load_or_create(&config_path)?;
    if was_created {
        info!("Field readiness: wrote default commented configuration to {:?}", config_path);
    }

    // Command-line flag overrides
    if let Some(port_idx) = args.iter().position(|a| a == "--port") {
        if let Some(p) = args.get(port_idx + 1).and_then(|p| p.parse::<u16>().ok()) {
            config.server.port = p;
        }
    }
    if args.iter().any(|a| a == "--public" || a == "-p") {
        config.server.public = true;
    }
    if let Some(db_idx) = args.iter().position(|a| a == "--db") {
        if let Some(db) = args.get(db_idx + 1) {
            config.storage.db_path = PathBuf::from(db);
        }
    }

    let db_path = config.storage.db_path.clone();

    // 3. Rebuild CLI Utility Option
    if let Some(rebuild_idx) = args.iter().position(|a| a == "--rebuild") {
        if let Some(bin_file) = args.get(rebuild_idx + 1) {
            info!("Running rebuild tool for '{}' -> '{:?}'", bin_file, db_path);
            let report = rebuild_from_bin(bin_file, &db_path, false)?;
            info!(
                "Rebuild complete! Session: {}, Packets: {}, Hash: {}",
                report.session_id, report.packet_count, report.rebuild_hash
            );
            return Ok(());
        } else {
            eprintln!("Error: --rebuild requires a .bin file argument");
            std::process::exit(1);
        }
    }

    // 4. Embedded Assets Verification & Smoke Test Mode (--headless --check)
    if is_check {
        info!("Running self-check smoke test...");
        let has_index = EmbeddedAssets::get("index.html").is_some();
        if !has_index {
            eprintln!("SMOKE TEST FAILED: index.html is missing from embedded assets!");
            std::process::exit(1);
        }

        // Test ephemeral listener binding
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let test_addr = listener.local_addr()?;

        let broadcaster = Broadcaster::new(32, Duration::from_secs(2));
        let session_path = PathBuf::from("/tmp/tmit_check_session.bin");
        let app_state = AppState {
            broadcaster: broadcaster.clone(),
            start_time: Instant::now(),
            session_path: Arc::new(session_path),
            packets_received: Arc::new(AtomicU64::new(0)),
            metrics: Arc::new(daemon::raw_logger::RawLoggerMetrics::new()),
            serial_connected: Arc::new(AtomicBool::new(false)),
            db_path: Arc::new(db_path.clone()),
            tracker_enabled: Some(Arc::new(AtomicBool::new(true))),
            auth_token: Arc::new(config.server.auth_token.clone()),
            serial_manager: None,
            server_port: test_addr.port(),
            is_public: false,
            shutdown_tx: None,
        };

        let (_addr, server_task) = start_server_with_listener(listener, app_state).await?;

        // HTTP self-check request to /health
        let health_url = format!("http://{}/health", test_addr);
        let client = reqwest_minimal_get(&health_url).await;
        if client.is_err() || !client.unwrap().contains("\"status\":\"ok\"") {
            eprintln!("SMOKE TEST FAILED: /health did not answer with status ok");
            std::process::exit(1);
        }

        // HTTP request to / (proves UI page is embedded and served)
        let root_url = format!("http://{}/", test_addr);
        let root_html = reqwest_minimal_get(&root_url).await;
        let root_ok = match root_html {
            Ok(ref html) => html.contains("<html") || html.contains("<!DOCTYPE html>"),
            Err(_) => false,
        };
        if !root_ok {
            eprintln!("SMOKE TEST FAILED: Embedded root UI page could not be served!");
            std::process::exit(1);
        }

        server_task.abort();
        println!("SMOKE TEST PASSED: v{} (Health: OK, Embedded UI: Verified)", VERSION);
        return Ok(());
    }

    // 5. Startup Crash Recovery
    {
        let mut conn = open_or_create_db(&db_path)?;
        let recovery_reports = run_startup_crash_recovery(&mut conn)?;
        if !recovery_reports.is_empty() {
            info!(
                "Startup crash recovery: recovered {} session(s) from raw log tails.",
                recovery_reports.len()
            );
        }
    }

    // 6. Ensure Storage Directories Exist
    let _ = fs::create_dir_all(&config.storage.sessions_dir);
    let _ = fs::create_dir_all(&config.storage.logs_dir);
    if let Some(parent) = db_path.parent() {
        let _ = fs::create_dir_all(parent);
    }

    // Load schema for session header hashing
    let schema_bytes = fs::read("docs/schema.yaml")
        .or_else(|_| fs::read("../docs/schema.yaml"))
        .unwrap_or_else(|_| b"StandardFlightTelemetry".to_vec());

    // 7. Initialize Raw Logger with Dedicated Session Directory
    let mut logger_config = RawLoggerConfig::default();
    logger_config.session_dir = config.storage.sessions_dir.clone();
    let (logger_handle, logger_thread) = RawLogger::start(logger_config, &schema_bytes)?;
    let session_path = logger_handle.session_path().to_path_buf();
    info!("Raw Logger active. Session archive: {:?}", session_path);

    // 8. Initialize SQLite Writer
    let session_id = session_path
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();

    let now_iso = chrono::Utc::now().to_rfc3339();
    let schema_hash_hex = hex_digest(&schema_bytes);

    let session_record = SessionRecord {
        session_id: session_id.clone(),
        name: "Field Flight Session".into(),
        created_at: now_iso,
        schema_hash: schema_hash_hex,
        raw_log_path: session_path.to_string_lossy().to_string(),
        status: "ACTIVE".into(),
        packet_count: 0,
        start_onboard_ts: None,
        end_onboard_ts: None,
        start_time_s: None,
        end_time_s: None,
        start_host_monotonic_ns: Some(Instant::now().elapsed().as_nanos() as u64),
        end_host_monotonic_ns: None,
        start_host_wall_clock_ns: Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos() as u64,
        ),
        end_host_wall_clock_ns: None,
    };

    let db_config = DbWriterConfig {
        db_path: db_path.clone(),
        batch_size: 500,
        batch_timeout: Duration::from_millis(100),
        channel_capacity: 8192,
    };

    let (db_writer_handle, _db_writer_thread) = DbWriter::spawn(db_config, session_record)?;
    info!("Warm-path SQLite writer active for session '{}'", session_id);

    // 9. Port Binding with Automatic Increment on Conflict
    let bind_ip: std::net::IpAddr = if config.server.public {
        std::net::IpAddr::V4(std::net::Ipv4Addr::new(0, 0, 0, 0))
    } else {
        std::net::IpAddr::V4(std::net::Ipv4Addr::new(127, 0, 0, 1))
    };

    let listener = bind_listener_with_retry(
        bind_ip,
        config.server.port,
        config.server.auto_port_pick,
    ).await?;

    let bound_port = listener.local_addr()?.port();

    // 10. Pipeline Channels & Ingestion Tasks
    let broadcaster = Broadcaster::new(128, Duration::from_secs(5));
    let packets_received = Arc::new(AtomicU64::new(0));
    let serial_connected = Arc::new(AtomicBool::new(false));
    let tracker_enabled = Arc::new(AtomicBool::new(config.telemetry.tracker_enabled));

    let (reader_parser_tx, reader_parser_rx) = flume::bounded::<RawChunk>(1024);
    let fanout = TelemetryFanout::new(256);
    let fanout_publisher = fanout.clone();
    let broadcaster_clone = broadcaster.clone();
    let packets_received_clone = Arc::clone(&packets_received);
    let db_writer_clone = db_writer_handle.clone();

    // 11. Direct Tracker Task (Bounded drop-oldest, non-blocking)
    let (tracker_tx, tracker_rx) = flume::bounded::<daemon::telemetry::StandardFlightTelemetry>(256);
    let tracker_rx_drain = tracker_rx.clone();
    let tracker_broadcaster = broadcaster.clone();
    let tracker_db_writer = db_writer_handle.clone();
    let tracker_enabled_clone = Arc::clone(&tracker_enabled);

    tokio::spawn(async move {
        let mut tracker = daemon::tracker::DirectTracker::new();
        while let Ok(telem) = tracker_rx.recv_async().await {
            if !tracker_enabled_clone.load(Ordering::Relaxed) {
                continue;
            }
            let state = tracker.process_packet(telem);
            tracker_broadcaster.broadcast_tracked_state(&state).await;
            tracker_db_writer.log_tracked_state(state);
        }
    });

    // 12. Streaming Parser Task
    let tracker_enabled_for_parser = Arc::clone(&tracker_enabled);
    tokio::spawn(async move {
        let mut parser = StreamingParser::new();
        while let Ok(chunk) = reader_parser_rx.recv_async().await {
            let frames = parser.feed(&chunk.data, chunk.monotonic_ns, chunk.wall_clock_ns);
            for frame in frames {
                packets_received_clone.fetch_add(1, Ordering::Relaxed);
                db_writer_clone.log_frame(frame.clone());
                broadcaster_clone.broadcast_telemetry(&frame).await;
                fanout_publisher.publish(frame.clone());

                if tracker_enabled_for_parser.load(Ordering::Relaxed) {
                    if tracker_tx.is_full() {
                        let _ = tracker_rx_drain.try_recv();
                    }
                    let _ = tracker_tx.try_send(frame.telemetry);
                }
            }
        }
    });

    // 13. Dynamic Serial Manager
    let serial_manager = SerialManager::new(
        logger_handle.clone(),
        reader_parser_tx.clone(),
        Arc::clone(&serial_connected),
    );

    // 14. Replay or Hardware Transceiver Startup
    let replay_path = args
        .iter()
        .position(|a| a == "--replay")
        .and_then(|idx| args.get(idx + 1))
        .cloned();

    let replay_rate: u64 = args
        .iter()
        .position(|a| a == "--rate")
        .and_then(|idx| args.get(idx + 1))
        .and_then(|r| r.parse::<u64>().ok())
        .unwrap_or(20);

    if let Some(path) = &replay_path {
        info!("Replay mode active: streaming '{}' at {} Hz", path, replay_rate);
        let data = fs::read(path)?;
        let start_time = Instant::now();
        let chunk_interval = Duration::from_millis(1000 / replay_rate.max(1));
        let broadcaster_wait = broadcaster.clone();
        let replay_logger = logger_handle.clone();
        let replay_parser_tx = reader_parser_tx.clone();
        serial_connected.store(true, Ordering::Relaxed);

        tokio::spawn(async move {
            info!("Replay waiting for first client to connect...");
            while broadcaster_wait.client_count().await == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            info!("Client connected! Starting replay of {} bytes...", data.len());
            tokio::time::sleep(Duration::from_millis(50)).await;

            let mut offset = 0;
            let chunk_size = 86;
            while offset < data.len() {
                let end = (offset + chunk_size).min(data.len());
                let chunk_bytes = data[offset..end].to_vec();
                offset = end;

                let monotonic_ns = start_time.elapsed().as_nanos() as u64;
                let wall_clock_ns = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos() as u64;

                let chunk = RawChunk {
                    monotonic_ns,
                    wall_clock_ns,
                    data: chunk_bytes.into(),
                };

                replay_logger.log_chunk(chunk.clone());
                if replay_parser_tx.send_async(chunk).await.is_err() {
                    break;
                }
                tokio::time::sleep(chunk_interval).await;
            }
            info!("Replay finished: all {} bytes streamed.", data.len());
        });
    } else {
        // Attempt configured or automatic radio connection
        if !config.serial.port.is_empty() {
            info!("Connecting to configured serial port '{}'...", config.serial.port);
            let _ = serial_manager.connect(&config.serial.port, config.serial.baud_rate).await;
        } else if config.serial.auto_connect {
            let candidates = SerialManager::list_ports();
            let recommended: Vec<_> = candidates.iter().filter(|p| p.is_candidate).collect();
            if recommended.len() == 1 {
                let target = &recommended[0].port_name;
                info!("Auto-detected single radio transceiver on '{}'. Connecting...", target);
                let _ = serial_manager.connect(target, config.serial.baud_rate).await;
            } else if !candidates.is_empty() {
                info!(
                    "Found {} candidate serial ports. Select in the web dashboard or edit tmit.toml",
                    candidates.len()
                );
            }
        }
    }

    // 15. Start Axum Telemetry Server with Embedded UI
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::broadcast::channel::<()>(1);
    let auth_token = Arc::new(config.server.auth_token.clone());

    let app_state = AppState {
        broadcaster: broadcaster.clone(),
        start_time: Instant::now(),
        session_path: Arc::new(session_path),
        packets_received: Arc::clone(&packets_received),
        metrics: Arc::clone(&logger_handle.metrics),
        serial_connected: Arc::clone(&serial_connected),
        db_path: Arc::new(db_path),
        tracker_enabled: Some(Arc::clone(&tracker_enabled)),
        auth_token: Arc::clone(&auth_token),
        serial_manager: Some(serial_manager.clone()),
        server_port: bound_port,
        is_public: config.server.public,
        shutdown_tx: Some(shutdown_tx.clone()),
    };

    let (_server_addr, _server_task) = start_server_with_listener(listener, app_state).await?;

    // 16. Field Ready Terminal Banner
    print_banner(bound_port, config.server.public, &config.server.auth_token);

    // 17. Launch Browser on Host (unless --headless or --check or replay)
    if !is_headless && !is_check && replay_path.is_none() {
        let open_url = format!("http://localhost:{}", bound_port);
        tokio::task::spawn_blocking(move || {
            #[cfg(target_os = "windows")]
            let _ = std::process::Command::new("cmd").args(["/C", "start", &open_url]).spawn();
            #[cfg(target_os = "macos")]
            let _ = std::process::Command::new("open").arg(&open_url).spawn();
            #[cfg(target_os = "linux")]
            let _ = std::process::Command::new("xdg-open").arg(&open_url).spawn();
        });
    }

    // 18. Graceful Shutdown Listener (Ctrl+C or UI Shutdown Button)
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            info!("Received Ctrl+C interrupt signal. Beginning graceful shutdown...");
        }
        _ = shutdown_rx.recv() => {
            info!("Received UI / API shutdown command. Beginning graceful shutdown...");
        }
    }

    // Disconnect serial radio
    serial_manager.disconnect().await;

    // Flush SQLite writer and sync WAL
    info!("Flushing SQLite telemetry database and syncing WAL checkpoint...");
    db_writer_handle.flush().await;
    db_writer_handle.close();

    // Flush Raw Logger to disk and sync file
    info!("Flushing raw telemetry log and syncing to persistent storage...");
    logger_handle.flush_sync();
    drop(logger_handle);
    drop(serial_manager);
    if let Err(e) = logger_thread.join() {
        error!("Error joining raw logger thread: {:?}", e);
    }

    info!("TMIT Ground Station shutdown cleanly. All flight data safely preserved.");
    Ok(())
}

fn print_banner(port: u16, is_public: bool, auth_token: &str) {
    let net = daemon::sys::get_network_info(port, is_public, auth_token);
    println!("\n==================================================================");
    println!("  TMIT FLIGHT GROUND STATION  v{}", VERSION);
    println!("==================================================================");
    println!("  Local Dashboard:    http://localhost:{}", port);
    if is_public && !net.lan_ips.is_empty() {
        println!("  Teammate Hotspot:   {}", net.primary_url);
        for url in net.host_urls.iter().filter(|u| !u.contains("localhost")) {
            println!("                      {}", url);
        }
    }
    println!("  Host Auth Token:    {}", auth_token);
    println!("  Mode:               Field Standalone (Embedded UI)");
    println!("==================================================================\n");
}

fn hex_digest(data: &[u8]) -> String {
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(data);
    format!("{:x}", hasher.finalize())
}

/// Minimal non-dependent HTTP GET client for the smoke test
async fn reqwest_minimal_get(url: &str) -> Result<String, Box<dyn std::error::Error>> {
    let parsed: axum::http::Uri = url.parse()?;
    let host = parsed.host().unwrap_or("127.0.0.1");
    let port = parsed.port_u16().unwrap_or(80);
    let path = parsed.path_and_query().map(|p| p.as_str()).unwrap_or("/");

    let addr = format!("{}:{}", host, port);
    let mut stream = tokio::net::TcpStream::connect(addr).await?;
    let request = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
        path, host
    );
    tokio::io::AsyncWriteExt::write_all(&mut stream, request.as_bytes()).await?;

    let mut response = Vec::new();
    tokio::io::AsyncReadExt::read_to_end(&mut stream, &mut response).await?;
    Ok(String::from_utf8_lossy(&response).to_string())
}
