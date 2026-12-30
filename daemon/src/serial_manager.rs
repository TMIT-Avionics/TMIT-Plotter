use crate::raw_logger::{RawChunk, RawLoggerHandle};
use crate::serial_reader::{SerialConfig, SerialReader, SerialReaderHandle};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tracing::{error, info};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SerialPortInfo {
    pub port_name: String,
    pub port_type: String,
    pub manufacturer: Option<String>,
    pub product: Option<String>,
    pub serial_number: Option<String>,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    #[serde(alias = "is_recommended")]
    pub is_candidate: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SerialStatus {
    pub connected: bool,
    #[serde(alias = "current_port")]
    pub port_name: Option<String>,
    pub baud_rate: Option<u32>,
    pub error_message: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ConnectPortRequest {
    pub port: String,
    pub baud_rate: Option<u32>,
}

struct SerialManagerState {
    active_handle: Option<SerialReaderHandle>,
    active_port: Option<String>,
    active_baud: Option<u32>,
}

#[derive(Clone)]
pub struct SerialManager {
    state: Arc<Mutex<SerialManagerState>>,
    logger_handle: RawLoggerHandle,
    parser_tx: flume::Sender<RawChunk>,
    serial_connected: Arc<AtomicBool>,
}

impl SerialManager {
    pub fn new(
        logger_handle: RawLoggerHandle,
        parser_tx: flume::Sender<RawChunk>,
        serial_connected: Arc<AtomicBool>,
    ) -> Self {
        Self {
            state: Arc::new(Mutex::new(SerialManagerState {
                active_handle: None,
                active_port: None,
                active_baud: None,
            })),
            logger_handle,
            parser_tx,
            serial_connected,
        }
    }

    /// Enumerate all candidate serial ports with rich hardware descriptors.
    pub fn list_ports() -> Vec<SerialPortInfo> {
        let ports = serialport::available_ports().unwrap_or_default();
        ports
            .into_iter()
            .map(|p| {
                let mut port_type = "Unknown".to_string();
                let mut manufacturer = None;
                let mut product = None;
                let mut serial_number = None;
                let mut vid = None;
                let mut pid = None;
                let mut is_candidate = false;

                match p.port_type {
                    serialport::SerialPortType::UsbPort(usb) => {
                        port_type = "USB".to_string();
                        manufacturer = usb.manufacturer.clone();
                        product = usb.product.clone();
                        serial_number = usb.serial_number.clone();
                        vid = Some(usb.vid);
                        pid = Some(usb.pid);

                        // Recommend known USB-UART chipsets commonly used in flight telemetry radios
                        let name_lower = format!(
                            "{} {} {}",
                            p.port_name,
                            manufacturer.as_deref().unwrap_or_default(),
                            product.as_deref().unwrap_or_default()
                        )
                        .to_lowercase();

                        if name_lower.contains("usb")
                            || name_lower.contains("uart")
                            || name_lower.contains("ftdi")
                            || name_lower.contains("cp210")
                            || name_lower.contains("ch340")
                            || name_lower.contains("silicon labs")
                            || name_lower.contains("teensy")
                            || name_lower.contains("arduino")
                            || name_lower.contains("rf")
                        {
                            is_candidate = true;
                        }
                    }
                    serialport::SerialPortType::PciPort => {
                        port_type = "PCI".to_string();
                    }
                    serialport::SerialPortType::BluetoothPort => {
                        port_type = "Bluetooth".to_string();
                    }
                    serialport::SerialPortType::Unknown => {
                        // Some virtual COM ports or loopbacks
                        if p.port_name.contains("USB") || p.port_name.contains("usb") {
                            is_candidate = true;
                        }
                    }
                }

                SerialPortInfo {
                    port_name: p.port_name,
                    port_type,
                    manufacturer,
                    product,
                    serial_number,
                    vid,
                    pid,
                    is_candidate,
                }
            })
            .collect()
    }

    /// Connect to a specific serial port with user-friendly error translations.
    pub async fn connect(&self, port_name: &str, baud_rate: u32) -> Result<(), String> {
        let mut state = self.state.lock().await;

        // Disconnect existing session if any
        if let Some(old_handle) = state.active_handle.take() {
            old_handle.stop();
            self.serial_connected.store(false, Ordering::Relaxed);
        }

        let port_to_test = port_name.to_string();
        // Test opening the port in a non-blocking background threadpool
        let probe_result = tokio::task::spawn_blocking(move || {
            serialport::new(&port_to_test, baud_rate)
                .timeout(Duration::from_millis(50))
                .open()
        })
        .await
        .map_err(|e| format!("Task join error: {}", e))?;

        match probe_result {
            Ok(port) => {
                drop(port); // Close test probe
            }
            Err(e) => {
                let err_str = e.to_string();
                let lower = err_str.to_lowercase();

                let friendly_msg = if lower.contains("access is denied")
                    || lower.contains("resource busy")
                    || lower.contains("permission denied")
                {
                    format!(
                        "Port '{}' is in use by another program (e.g. Serial Monitor or Arduino IDE), or requires administrator permissions. Please close other software and retry.",
                        port_name
                    )
                } else if lower.contains("no such file") || lower.contains("not found") {
                    format!(
                        "Port '{}' was not found. The telemetry transceiver may have been unplugged.",
                        port_name
                    )
                } else {
                    format!("Failed to open port '{}': {}", port_name, err_str)
                };

                error!("{}", friendly_msg);
                return Err(friendly_msg);
            }
        }

        let serial_config = SerialConfig {
            port_name: port_name.to_string(),
            baud_rate,
            initial_backoff_ms: 100,
            max_backoff_ms: 1000,
        };

        let (reader_handle, _thread) = SerialReader::spawn(
            serial_config,
            self.logger_handle.clone(),
            self.parser_tx.clone(),
        );

        state.active_handle = Some(reader_handle);
        state.active_port = Some(port_name.to_string());
        state.active_baud = Some(baud_rate);
        self.serial_connected.store(true, Ordering::Relaxed);

        info!("SerialManager connected to '{}' @ {} baud", port_name, baud_rate);
        Ok(())
    }

    /// Disconnect from current serial port.
    pub async fn disconnect(&self) {
        let mut state = self.state.lock().await;
        if let Some(handle) = state.active_handle.take() {
            handle.stop();
        }
        state.active_port = None;
        state.active_baud = None;
        self.serial_connected.store(false, Ordering::Relaxed);
        info!("SerialManager disconnected.");
    }

    /// Get current serial connection status.
    pub async fn status(&self) -> SerialStatus {
        let state = self.state.lock().await;
        SerialStatus {
            connected: self.serial_connected.load(Ordering::Relaxed),
            port_name: state.active_port.clone(),
            baud_rate: state.active_baud,
            error_message: None,
        }
    }
}
