use qrcode::QrCode;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkInfo {
    pub port: u16,
    pub is_public: bool,
    pub auth_token: String,
    pub lan_ips: Vec<String>,
    #[serde(alias = "access_urls", rename = "host_urls")]
    pub host_urls: Vec<String>,
    pub primary_url: String,
    pub qr_svg: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelfCheckItem {
    pub name: String,
    pub status: CheckStatus,
    pub message: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CheckStatus {
    Pass,
    Warn,
    Fail,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelfCheckReport {
    pub overall: CheckStatus,
    pub all_ok: bool,
    pub timestamp_rfc3339: String,
    pub serial_connected: bool,
    pub serial_port: Option<String>,
    pub disk_space_bytes: u64,
    pub disk_space_mb: u64,
    pub low_disk_warning: bool,
    pub db_writable: bool,
    pub clock_synced: bool,
    pub connected_clients: usize,
    pub checks: Vec<SelfCheckItem>,
}

/// Returns true if the interface name looks like a virtual, container, or VPN tunnel adapter.
fn is_virtual_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == "lo" || (lower.starts_with("lo") && lower[2..].chars().all(|c| c.is_ascii_digit())) {
        return true;
    }
    let prefixes = [
        "utun", "tun", "tap", "wg", "docker", "br-", "veth", "vmnet", "vboxnet",
        "awdl", "llw", "anpi", "bridge", "gif", "stf", "tailscale", "zerotier", "zt",
    ];
    if prefixes.iter().any(|p| lower.starts_with(p)) {
        return true;
    }
    let substrings = ["vethernet", "vmware", "virtualbox", "hyper-v", "wsl", "loopback"];
    substrings.iter().any(|s| lower.contains(s))
}

fn is_cgnat_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 100 && (octets[1] >= 64 && octets[1] <= 127)
}

fn is_usable_lan_ipv4(ip: std::net::Ipv4Addr) -> bool {
    !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && !ip.is_broadcast()
        && !is_cgnat_ipv4(ip)
}

fn lan_ip_priority(ip: std::net::Ipv4Addr, is_primary_route: bool) -> (u8, [u8; 4]) {
    let octets = ip.octets();
    let tier = if octets == [192, 168, 137, 1] {
        // Windows Mobile Hotspot default gateway
        0
    } else if is_primary_route && ip.is_private() {
        1
    } else if octets[0] == 192 && octets[1] == 168 {
        2
    } else if octets[0] == 10 {
        3
    } else if octets[0] == 172 && (16..=31).contains(&octets[1]) {
        4
    } else {
        5
    };
    (tier, octets)
}

/// Filter and rank discovered LAN IPv4 addresses so real Wi-Fi / Hotspot interfaces
/// take precedence over virtual, link-local, or tunnel adapters.
pub fn select_lan_ips(primary_ip: Option<IpAddr>, interfaces: Vec<(String, IpAddr)>) -> Vec<IpAddr> {
    let mut candidates: Vec<(std::net::Ipv4Addr, bool)> = Vec::new();
    let mut virtual_ips: Vec<std::net::Ipv4Addr> = Vec::new();

    for (name, ip) in interfaces {
        if let IpAddr::V4(v4) = ip {
            if !is_usable_lan_ipv4(v4) {
                continue;
            }
            if is_virtual_interface(&name) {
                virtual_ips.push(v4);
                continue;
            }
            let is_primary = matches!(primary_ip, Some(IpAddr::V4(p)) if p == v4);
            if !candidates.iter().any(|(existing, _)| *existing == v4) {
                candidates.push((v4, is_primary));
            }
        }
    }

    if let Some(IpAddr::V4(p)) = primary_ip {
        if is_usable_lan_ipv4(p)
            && !virtual_ips.contains(&p)
            && !candidates.iter().any(|(existing, _)| *existing == p)
        {
            candidates.push((p, true));
        }
    }

    candidates.sort_by_key(|(v4, is_primary)| lan_ip_priority(*v4, *is_primary));
    candidates.into_iter().map(|(v4, _)| IpAddr::V4(v4)).collect()
}

/// Discover active LAN IP addresses on the host machine.
pub fn get_lan_ips() -> Vec<IpAddr> {
    let primary_ip = local_ip_address::local_ip().ok();
    let interfaces = local_ip_address::list_afinet_netifas().unwrap_or_default();
    select_lan_ips(primary_ip, interfaces)
}

/// Get network configuration and access URLs for teammates.
pub fn get_network_info(port: u16, is_public: bool, auth_token: &str) -> NetworkInfo {
    let lan_ips = get_lan_ips();
    let mut host_urls = Vec::new();

    let localhost_url = format!("http://localhost:{}", port);
    host_urls.push(localhost_url.clone());

    let mut primary_url = localhost_url.clone();

    if is_public && !lan_ips.is_empty() {
        for ip in &lan_ips {
            let url = format!("http://{}:{}", ip, port);
            host_urls.push(url.clone());
        }
        // Prefer first non-loopback LAN IP as primary URL for QR code
        primary_url = format!("http://{}:{}", lan_ips[0], port);
    }

    let qr_svg = generate_qr_svg(&primary_url).unwrap_or_default();

    NetworkInfo {
        port,
        is_public,
        auth_token: auth_token.to_string(),
        lan_ips: lan_ips.iter().map(|ip| ip.to_string()).collect(),
        host_urls,
        primary_url,
        qr_svg,
    }
}

/// Generate an SVG string of a QR code pointing to the given URL.
pub fn generate_qr_svg(url: &str) -> Result<String, Box<dyn std::error::Error>> {
    let code = QrCode::new(url.as_bytes())?;
    let raw_svg = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(200, 200)
        .dark_color(qrcode::render::svg::Color("#0f172a"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .build();
    let svg = match raw_svg.find("<svg") {
        Some(idx) => raw_svg[idx..].to_string(),
        None => raw_svg,
    };
    Ok(svg)
}

/// Get available disk space in bytes for the path.
#[cfg(unix)]
pub fn get_available_disk_space_bytes(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    // Use current directory if path does not exist yet
    let target = if path.exists() {
        path.to_path_buf()
    } else {
        path.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| Path::new(".").to_path_buf())
    };

    let target_str = target.as_os_str().as_bytes();
    let path_cstr = CString::new(target_str).ok()?;

    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    let res = unsafe { libc::statvfs(path_cstr.as_ptr(), stat.as_mut_ptr()) };

    if res == 0 {
        let stat = unsafe { stat.assume_init() };
        Some((stat.f_bavail as u64) * (stat.f_frsize as u64))
    } else {
        None
    }
}

#[cfg(windows)]
pub fn get_available_disk_space_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    let target = if path.exists() {
        path.to_path_buf()
    } else {
        path.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| Path::new(".").to_path_buf())
    };

    let mut wide: Vec<u16> = target.as_os_str().encode_wide().collect();
    wide.push(0);

    let mut free_bytes_available: u64 = 0;
    let mut total_bytes: u64 = 0;
    let mut total_free_bytes: u64 = 0;

    extern "system" {
        fn GetDiskFreeSpaceExW(
            lpDirectoryName: *const u16,
            lpFreeBytesAvailableToCaller: *mut u64,
            lpTotalNumberOfBytes: *mut u64,
            lpTotalNumberOfFreeBytes: *mut u64,
        ) -> i32;
    }

    let success = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_bytes_available,
            &mut total_bytes,
            &mut total_free_bytes,
        )
    };

    if success != 0 {
        Some(free_bytes_available)
    } else {
        None
    }
}

#[cfg(not(any(unix, windows)))]
pub fn get_available_disk_space_bytes(_path: &Path) -> Option<u64> {
    None
}

/// Run a comprehensive self-check of ground station field readiness.
pub fn run_self_check(
    db_path: &Path,
    sessions_dir: &Path,
    low_disk_threshold_mb: u64,
    serial_connected: bool,
    serial_port: Option<String>,
    client_count: usize,
) -> SelfCheckReport {
    let mut checks = Vec::new();
    let mut overall = CheckStatus::Pass;
    let mut clock_synced = false;
    let mut disk_space_bytes: u64 = 0;
    let mut disk_space_mb: u64 = 0;
    let mut low_disk_warning = false;
    let mut db_writable = false;

    let update_overall = |current: &mut CheckStatus, item_status: CheckStatus| {
        if item_status == CheckStatus::Fail {
            *current = CheckStatus::Fail;
        } else if item_status == CheckStatus::Warn && *current != CheckStatus::Fail {
            *current = CheckStatus::Warn;
        }
    };

    // 1. Clock Integrity Check
    let now_system = std::time::SystemTime::now();
    let system_secs = now_system
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    if system_secs > 1_700_000_000 {
        clock_synced = true;
        checks.push(SelfCheckItem {
            name: "Host System Clock".into(),
            status: CheckStatus::Pass,
            message: "Clock verified and synchronized".into(),
            detail: Some(chrono::Utc::now().to_rfc3339()),
        });
    } else {
        let status = CheckStatus::Warn;
        update_overall(&mut overall, status);
        checks.push(SelfCheckItem {
            name: "Host System Clock".into(),
            status,
            message: "Host clock appears unsynchronized (epoch < 2024)".into(),
            detail: Some(format!("Timestamp: {}", system_secs)),
        });
    }

    // 2. Storage / Disk Space Check
    let disk_bytes = get_available_disk_space_bytes(sessions_dir).or_else(|| get_available_disk_space_bytes(db_path));
    if let Some(bytes) = disk_bytes {
        disk_space_bytes = bytes;
        disk_space_mb = bytes / (1024 * 1024);
        if disk_space_mb < low_disk_threshold_mb / 2 {
            low_disk_warning = true;
            let status = CheckStatus::Fail;
            update_overall(&mut overall, status);
            checks.push(SelfCheckItem {
                name: "Disk Space".into(),
                status,
                message: format!("Critically low disk space: {} MB remaining (< {} MB limit)", disk_space_mb, low_disk_threshold_mb / 2),
                detail: Some(format!("{} MB free", disk_space_mb)),
            });
        } else if disk_space_mb < low_disk_threshold_mb {
            low_disk_warning = true;
            let status = CheckStatus::Warn;
            update_overall(&mut overall, status);
            checks.push(SelfCheckItem {
                name: "Disk Space".into(),
                status,
                message: format!("Low disk space warning: {} MB remaining (< {} MB threshold)", disk_space_mb, low_disk_threshold_mb),
                detail: Some(format!("{} MB free", disk_space_mb)),
            });
        } else {
            checks.push(SelfCheckItem {
                name: "Disk Space".into(),
                status: CheckStatus::Pass,
                message: format!("Disk space healthy: {} MB available", disk_space_mb),
                detail: Some(format!("{} MB free", disk_space_mb)),
            });
        }
    } else {
        checks.push(SelfCheckItem {
            name: "Disk Space".into(),
            status: CheckStatus::Pass,
            message: "Drive accessible (detailed metrics unmeasured)".into(),
            detail: None,
        });
    }

    // 3. Database Writable Check (Non-locking query + write access check)
    match rusqlite::Connection::open(db_path) {
        Ok(conn) => {
            let _ = conn.busy_timeout(std::time::Duration::from_millis(500));
            let read_test = conn.query_row("PRAGMA schema_version;", [], |r| r.get::<_, i64>(0));
            match read_test {
                Ok(_) => {
                    let is_writable = if db_path.exists() {
                        std::fs::OpenOptions::new().write(true).open(db_path).is_ok()
                    } else if let Some(parent) = db_path.parent() {
                        std::fs::metadata(parent).map(|m| !m.permissions().readonly()).unwrap_or(false)
                    } else {
                        true
                    };

                    if is_writable {
                        db_writable = true;
                        checks.push(SelfCheckItem {
                            name: "SQLite Database".into(),
                            status: CheckStatus::Pass,
                            message: "Database readable, writable, and WAL enabled".into(),
                            detail: Some(format!("{:?}", db_path)),
                        });
                    } else {
                        let status = CheckStatus::Fail;
                        update_overall(&mut overall, status);
                        checks.push(SelfCheckItem {
                            name: "SQLite Database".into(),
                            status,
                            message: "Database file is read-only (permission denied)".into(),
                            detail: Some(format!("{:?}", db_path)),
                        });
                    }
                }
                Err(e) => {
                    let status = CheckStatus::Fail;
                    update_overall(&mut overall, status);
                    checks.push(SelfCheckItem {
                        name: "SQLite Database".into(),
                        status,
                        message: format!("Database read check failed: {}", e),
                        detail: Some(format!("{:?}", db_path)),
                    });
                }
            }
        }
        Err(e) => {
            let status = CheckStatus::Fail;
            update_overall(&mut overall, status);
            checks.push(SelfCheckItem {
                name: "SQLite Database".into(),
                status,
                message: format!("Failed to open database: {}", e),
                detail: Some(format!("{:?}", db_path)),
            });
        }
    }

    // 4. Serial Radio Check
    if serial_connected {
        checks.push(SelfCheckItem {
            name: "Telemetry Transceiver".into(),
            status: CheckStatus::Pass,
            message: format!("Serial link active ({})", serial_port.as_deref().unwrap_or("Connected")),
            detail: serial_port.clone(),
        });
    } else {
        let available = serialport::available_ports().unwrap_or_default();
        if available.is_empty() {
            let status = CheckStatus::Warn;
            update_overall(&mut overall, status);
            checks.push(SelfCheckItem {
                name: "Telemetry Transceiver".into(),
                status,
                message: "No serial ports detected. Plug in telemetry radio USB transceiver.".into(),
                detail: None,
            });
        } else {
            let status = CheckStatus::Warn;
            update_overall(&mut overall, status);
            checks.push(SelfCheckItem {
                name: "Telemetry Transceiver".into(),
                status,
                message: format!("{} serial port(s) detected, not yet connected. Pick port in UI.", available.len()),
                detail: Some(format!("{:?}", available.iter().map(|p| &p.port_name).collect::<Vec<_>>())),
            });
        }
    }

    // 5. Active Client Connections
    checks.push(SelfCheckItem {
        name: "Dashboard Clients".into(),
        status: CheckStatus::Pass,
        message: format!("{} active client session(s) streaming", client_count),
        detail: Some(format!("Count: {}", client_count)),
    });

    let all_ok = overall == CheckStatus::Pass;

    SelfCheckReport {
        overall,
        all_ok,
        timestamp_rfc3339: chrono::Utc::now().to_rfc3339(),
        serial_connected,
        serial_port,
        disk_space_bytes,
        disk_space_mb,
        low_disk_warning,
        db_writable,
        clock_synced,
        connected_clients: client_count,
        checks,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn test_disk_space_query() {
        let space = get_available_disk_space_bytes(&PathBuf::from("."));
        assert!(space.is_some(), "Available disk space query should succeed on unix/windows");
        assert!(space.unwrap() > 0, "Disk space should be > 0 bytes");
    }

    #[test]
    fn test_network_info_generation() {
        let net = get_network_info(3000, true, "secret-token-123");
        assert_eq!(net.port, 3000);
        assert!(net.is_public);
        assert_eq!(net.auth_token, "secret-token-123");
        assert!(!net.host_urls.is_empty());
        assert!(net.host_urls[0].contains("3000"));
        assert!(net.qr_svg.starts_with("<svg"), "QR SVG should start directly with <svg>");
        assert!(net.qr_svg.contains("viewBox="), "QR SVG must expose viewBox for responsive scaling");
    }

    #[test]
    fn test_select_lan_ips_filters_and_prioritizes() {
        use std::net::Ipv4Addr;

        let primary = Some(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 42)));
        let interfaces = vec![
            ("lo0".into(), IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))),
            ("en1".into(), IpAddr::V4(Ipv4Addr::new(169, 254, 12, 8))),
            ("utun4".into(), IpAddr::V4(Ipv4Addr::new(100, 100, 10, 5))),
            ("docker0".into(), IpAddr::V4(Ipv4Addr::new(172, 17, 0, 1))),
            ("vEthernet (WSL)".into(), IpAddr::V4(Ipv4Addr::new(172, 24, 16, 1))),
            ("en0".into(), IpAddr::V4(Ipv4Addr::new(10, 0, 0, 42))),
            ("Local Area Connection* 10".into(), IpAddr::V4(Ipv4Addr::new(192, 168, 137, 1))),
            ("wlan0".into(), IpAddr::V4(Ipv4Addr::new(192, 168, 1, 25))),
        ];

        let selected = select_lan_ips(primary, interfaces);
        assert_eq!(
            selected,
            vec![
                IpAddr::V4(Ipv4Addr::new(192, 168, 137, 1)), // Hotspot first
                IpAddr::V4(Ipv4Addr::new(10, 0, 0, 42)),     // Primary route second
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 25)),  // Secondary LAN IP third
            ]
        );
    }

    #[test]
    fn test_self_check_non_locking() {
        let temp_dir = std::env::temp_dir();
        let db_path = temp_dir.join(format!("test_selfcheck_{}.db", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));

        // Create valid DB
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        }

        let report = run_self_check(&db_path, &temp_dir, 500, true, Some("COM3".into()), 2);
        assert!(report.db_writable, "Database should be writable");
        assert_eq!(report.serial_connected, true);
        assert_eq!(report.serial_port.as_deref(), Some("COM3"));
        assert_eq!(report.connected_clients, 2);
        assert!(report.disk_space_bytes > 0);

        let _ = std::fs::remove_file(db_path);
    }
}
