use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tracing::info;

pub const DEFAULT_CONFIG_FILENAME: &str = "tmit.toml";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    pub server: ServerConfigSection,
    pub serial: SerialConfigSection,
    pub storage: StorageConfigSection,
    pub telemetry: TelemetryConfigSection,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfigSection {
    pub port: u16,
    pub public: bool,
    pub auth_token: String,
    pub auto_port_pick: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SerialConfigSection {
    pub port: String,
    pub baud_rate: u32,
    pub auto_connect: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageConfigSection {
    pub db_path: PathBuf,
    pub sessions_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub low_disk_threshold_mb: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TelemetryConfigSection {
    pub tracker_enabled: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            server: ServerConfigSection {
                port: 3000,
                public: true,
                auth_token: "auto".into(),
                auto_port_pick: true,
            },
            serial: SerialConfigSection {
                port: "".into(),
                baud_rate: 115200,
                auto_connect: true,
            },
            storage: StorageConfigSection {
                db_path: PathBuf::from("data/tmit.db"),
                sessions_dir: PathBuf::from("sessions"),
                logs_dir: PathBuf::from("logs"),
                low_disk_threshold_mb: 1000,
            },
            telemetry: TelemetryConfigSection {
                tracker_enabled: true,
            },
        }
    }
}

pub const DEFAULT_CONFIG_TEMPLATE: &str = r#"# =====================================================================
# TMIT Ground Station & Flight Telemetry Configuration
# Generated automatically with field-ready defaults.
# Edit this file for advanced launch-site setups; all core features work
# directly from the UI without touching this file.
# =====================================================================

[server]
# Port to listen on (default 3000; will automatically pick 3001+ if occupied)
port = 3000

# Set to true to allow teammate devices (phones, laptops) to connect over Wi-Fi / Hotspot.
# When true, binds to 0.0.0.0; when false, binds to 127.0.0.1 (localhost only).
public = true

# Authentication token for remote configuration and serial control.
# - "auto": generates a secure 6-character token displayed in the UI and terminal
# - Any string: your custom secret password
# - Guests connecting without the token get read-only access (telemetry & playback).
auth_token = "auto"

# Automatically try the next port (3001, 3002, ...) if port is already in use
auto_port_pick = true

[serial]
# Serial port device (e.g. "COM3" on Windows, "/dev/cu.usbserial-110" on macOS/Linux).
# Leave empty to pick visually from the UI or auto-detect on startup.
port = ""

# Telemetry baud rate
baud_rate = 115200

# Automatically connect if a single telemetry radio transceiver is plugged in
auto_connect = true

[storage]
# Path to warm-path SQLite database
db_path = "data/tmit.db"

# Directory where raw bit-level session logs are saved
sessions_dir = "sessions"

# Directory where rotating operational logs are written
logs_dir = "logs"

# Warn when free disk space falls below this threshold in MB
low_disk_threshold_mb = 1000

[telemetry]
# Enable direct onboard-state tracking and ENU orbit estimation
tracker_enabled = true
"#;

impl AppConfig {
    /// Loads configuration from the specified path or creates a default commented file if missing.
    /// Returns `(config, was_created)`.
    pub fn load_or_create(path: &Path) -> Result<(Self, bool), Box<dyn std::error::Error>> {
        if path.exists() {
            let content = fs::read_to_string(path)?;
            let mut cfg: AppConfig = toml::from_str(&content)?;
            if cfg.server.auth_token == "auto" {
                cfg.server.auth_token = generate_random_token();
            }
            info!("Loaded configuration from {:?}", path);
            Ok((cfg, false))
        } else {
            // Write commented default template
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    let _ = fs::create_dir_all(parent);
                }
            }
            fs::write(path, DEFAULT_CONFIG_TEMPLATE)?;
            info!("Created default configuration file at {:?}", path);
            let mut cfg = AppConfig::default();
            if cfg.server.auth_token == "auto" {
                cfg.server.auth_token = generate_random_token();
            }
            Ok((cfg, true))
        }
    }
}

pub fn generate_random_token() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    let num: u32 = rng.gen_range(1000..9999);
    format!("TMIT-{}", num)
}
