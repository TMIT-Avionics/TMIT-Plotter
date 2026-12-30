use crate::streaming_parser::ParsedTelemetryFrame;
use crate::telemetry::StandardFlightTelemetry;
use axum::extract::ws::Message;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, RwLock};
use tracing::info;

/// One compact tagged message format for WebSocket communication.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type")]
pub enum ServerWireMessage {
    #[serde(rename = "telemetry")]
    Telemetry {
        seq: u64,
        recv_monotonic_ns: u64,
        recv_wall_clock_ns: u64,
        is_plausible: bool,
        plausibility_flags: u32,
        payload: StandardFlightTelemetry,
    },
    #[serde(rename = "tracked_state")]
    TrackedState {
        seq: u64,
        payload: crate::tracker::TrackedState,
    },
    #[serde(rename = "status")]
    Status {
        uptime_s: f64,
        active_clients: usize,
        packets_received: u64,
        dropped_chunks: u64,
        session_file: String,
    },
    #[serde(rename = "gap")]
    Gap {
        expected_seq: u64,
        received_seq: u64,
        missed_count: u64,
    },
    #[serde(rename = "error")]
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientMetricsSnapshot {
    pub client_id: usize,
    pub connected_duration_s: f64,
    pub sent_frames: u64,
    pub dropped_frames: u64,
    pub queue_len: usize,
}

pub struct ClientQueueState {
    pub id: usize,
    pub connected_at: Instant,
    pub queue: Mutex<VecDeque<Message>>,
    pub capacity: usize,
    pub notify: Notify,
    pub sent_frames: AtomicU64,
    pub dropped_frames: AtomicU64,
}

impl ClientQueueState {
    pub fn new(id: usize, capacity: usize) -> Self {
        Self {
            id,
            connected_at: Instant::now(),
            queue: Mutex::new(VecDeque::with_capacity(capacity)),
            capacity,
            notify: Notify::new(),
            sent_frames: AtomicU64::new(0),
            dropped_frames: AtomicU64::new(0),
        }
    }

    /// Pushes a message into the bounded queue with a drop-oldest policy.
    /// Never stalls the caller (broadcaster / serial reader).
    pub fn push_drop_oldest(&self, msg: Message) {
        let mut q = match self.queue.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if q.len() >= self.capacity {
            q.pop_front();
            self.dropped_frames.fetch_add(1, Ordering::Relaxed);
        }
        q.push_back(msg);
        self.notify.notify_one();
    }

    pub fn pop_all(&self) -> VecDeque<Message> {
        let mut q = match self.queue.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        std::mem::take(&mut *q)
    }

    pub fn snapshot(&self) -> ClientMetricsSnapshot {
        let q_len = match self.queue.lock() {
            Ok(guard) => guard.len(),
            Err(poisoned) => poisoned.into_inner().len(),
        };
        ClientMetricsSnapshot {
            client_id: self.id,
            connected_duration_s: self.connected_at.elapsed().as_secs_f64(),
            sent_frames: self.sent_frames.load(Ordering::Relaxed),
            dropped_frames: self.dropped_frames.load(Ordering::Relaxed),
            queue_len: q_len,
        }
    }
}

#[derive(Clone)]
pub struct Broadcaster {
    clients: Arc<RwLock<HashMap<usize, Arc<ClientQueueState>>>>,
    next_client_id: Arc<AtomicUsize>,
    queue_capacity: usize,
    stall_timeout: Duration,
    pub total_broadcasts: Arc<AtomicU64>,
}

impl Broadcaster {
    pub fn new(queue_capacity: usize, stall_timeout: Duration) -> Self {
        Self {
            clients: Arc::new(RwLock::new(HashMap::new())),
            next_client_id: Arc::new(AtomicUsize::new(1)),
            queue_capacity,
            stall_timeout,
            total_broadcasts: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn stall_timeout(&self) -> Duration {
        self.stall_timeout
    }

    /// Registers a new connected client and returns its queue state handle.
    pub async fn register_client(&self) -> Arc<ClientQueueState> {
        let id = self.next_client_id.fetch_add(1, Ordering::Relaxed);
        let client_state = Arc::new(ClientQueueState::new(id, self.queue_capacity));
        {
            let mut clients = self.clients.write().await;
            clients.insert(id, Arc::clone(&client_state));
        }
        info!("WebSocket client #{} connected. Active clients: {}", id, self.client_count().await);
        client_state
    }

    /// Unregisters a client when disconnected.
    pub async fn unregister_client(&self, id: usize) {
        let mut clients = self.clients.write().await;
        if clients.remove(&id).is_some() {
            info!("WebSocket client #{} disconnected. Remaining clients: {}", id, clients.len());
        }
    }

    pub async fn client_count(&self) -> usize {
        self.clients.read().await.len()
    }

    /// Obtains a real-time snapshot of metrics for all connected clients.
    pub async fn client_snapshots(&self) -> Vec<ClientMetricsSnapshot> {
        let clients = self.clients.read().await;
        clients.values().map(|c| c.snapshot()).collect()
    }

    /// Broadcasts a parsed telemetry frame to all active clients.
    /// Serializes once and non-blockingly enqueues with drop-oldest.
    pub async fn broadcast_telemetry(&self, frame: &ParsedTelemetryFrame) {
        let wire_msg = ServerWireMessage::Telemetry {
            seq: frame.seq,
            recv_monotonic_ns: frame.host_recv_monotonic_ns,
            recv_wall_clock_ns: frame.host_recv_wall_clock_ns,
            is_plausible: frame.is_plausible,
            plausibility_flags: frame.plausibility_flags,
            payload: frame.telemetry.clone(),
        };

        if let Ok(json_str) = serde_json::to_string(&wire_msg) {
            self.broadcast_raw(Message::Text(json_str)).await;
            self.total_broadcasts.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Broadcasts a tracked state to all active clients.
    pub async fn broadcast_tracked_state(&self, state: &crate::tracker::TrackedState) {
        let wire_msg = ServerWireMessage::TrackedState {
            seq: state.seq,
            payload: state.clone(),
        };

        if let Ok(json_str) = serde_json::to_string(&wire_msg) {
            self.broadcast_raw(Message::Text(json_str)).await;
            self.total_broadcasts.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Broadcasts a low-rate message (status, gap, error).
    pub async fn broadcast_message(&self, msg: &ServerWireMessage) {
        if let Ok(json_str) = serde_json::to_string(msg) {
            self.broadcast_raw(Message::Text(json_str)).await;
        }
    }

    async fn broadcast_raw(&self, ws_msg: Message) {
        let clients = self.clients.read().await;
        for client in clients.values() {
            client.push_drop_oldest(ws_msg.clone());
        }
    }
}
