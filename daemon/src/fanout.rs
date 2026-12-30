use crate::streaming_parser::ParsedTelemetryFrame;
use std::sync::Arc;
use tokio::sync::broadcast;

#[derive(Clone)]
pub struct TelemetryFanout {
    sender: broadcast::Sender<Arc<ParsedTelemetryFrame>>,
}

impl TelemetryFanout {
    pub fn new(capacity: usize) -> Self {
        let (sender, _) = broadcast::channel(capacity);
        Self { sender }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<ParsedTelemetryFrame>> {
        self.sender.subscribe()
    }

    pub fn publish(&self, frame: ParsedTelemetryFrame) {
        // Send to all subscribers; if no subscribers, broadcast silently ignores
        let _ = self.sender.send(Arc::new(frame));
    }
}

/// A test sink subscriber that receives parsed frames for testing and assertion.
pub struct TestSink {
    receiver: broadcast::Receiver<Arc<ParsedTelemetryFrame>>,
    pub collected: Vec<Arc<ParsedTelemetryFrame>>,
    pub skipped_count: u64,
}

impl TestSink {
    pub fn new(fanout: &TelemetryFanout) -> Self {
        Self {
            receiver: fanout.subscribe(),
            collected: Vec::new(),
            skipped_count: 0,
        }
    }

    pub fn poll_available(&mut self) -> usize {
        let mut count = 0;
        loop {
            match self.receiver.try_recv() {
                Ok(frame) => {
                    self.collected.push(frame);
                    count += 1;
                }
                Err(broadcast::error::TryRecvError::Lagged(skipped)) => {
                    self.skipped_count += skipped;
                    // Channel lagged, continue draining to catch up
                }
                Err(broadcast::error::TryRecvError::Empty) | Err(broadcast::error::TryRecvError::Closed) => {
                    break;
                }
            }
        }
        count
    }
}
