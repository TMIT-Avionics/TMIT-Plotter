use crate::telemetry::StandardFlightTelemetry;
use serde::{Deserialize, Serialize};

pub const FLAG_PRESSURE_OUT_OF_BOUNDS: u32 = 1 << 0;
pub const FLAG_TEMP_OUT_OF_BOUNDS: u32 = 1 << 1;
pub const FLAG_ALT_OUT_OF_BOUNDS: u32 = 1 << 2;
pub const FLAG_GPS_OUT_OF_BOUNDS: u32 = 1 << 3;
pub const FLAG_GPS_FIX_INVALID: u32 = 1 << 4;
pub const FLAG_TIME_BACKWARDS: u32 = 1 << 5;
pub const FLAG_TIME_DUPLICATE: u32 = 1 << 6;
pub const FLAG_ALT_JUMP: u32 = 1 << 7;
pub const FLAG_VEL_JUMP: u32 = 1 << 8;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedTelemetryFrame {
    pub seq: u64,
    pub host_recv_monotonic_ns: u64,
    pub host_recv_wall_clock_ns: u64,
    pub telemetry: StandardFlightTelemetry,
    pub is_plausible: bool,
    pub plausibility_flags: u32,
    pub plausibility_reasons: Vec<String>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct ParserCounters {
    pub packets_ok: u64,
    pub checksum_failures: u64,
    pub implausible_packets: u64,
    pub bytes_discarded: u64,
    pub gaps: u64,
    pub duplicates: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum FramingMode {
    #[default]
    Auto,
    SyncPrefixed,
    Unframed,
}

pub struct StreamingParser {
    buffer: Vec<u8>,
    head: usize,
    seq_counter: u64,
    last_packet: Option<StandardFlightTelemetry>,
    pub counters: ParserCounters,
    pub mode: FramingMode,
}

impl StreamingParser {
    pub fn new() -> Self {
        Self::with_mode(FramingMode::Auto)
    }

    pub fn with_mode(mode: FramingMode) -> Self {
        Self {
            buffer: Vec::with_capacity(16 * 1024),
            head: 0,
            seq_counter: 0,
            last_packet: None,
            counters: ParserCounters::default(),
            mode,
        }
    }

    /// Feed incoming raw byte chunks and extract all available parsed frames.
    /// Resilient to split packets, prepended garbage, and framing jitter.
    pub fn feed(
        &mut self,
        chunk: &[u8],
        recv_monotonic_ns: u64,
        recv_wall_clock_ns: u64,
    ) -> Vec<ParsedTelemetryFrame> {
        self.compact_if_needed();
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();

        while self.buffer.len() - self.head >= StandardFlightTelemetry::PACKET_SIZE {
            let unread_len = self.buffer.len() - self.head;

            // Case 1: Check for sync preamble [0xAA, 0x55] at cursor (88-byte framed wire packet)
            if self.mode != FramingMode::Unframed
                && self.buffer[self.head] == StandardFlightTelemetry::SYNC_BYTE_1
                && self.buffer.get(self.head + 1) == Some(&StandardFlightTelemetry::SYNC_BYTE_2)
            {
                if unread_len < StandardFlightTelemetry::FRAMED_PACKET_SIZE {
                    // Frame header found but full 86-byte payload not yet received across stream
                    break;
                }

                let payload_slice = &self.buffer[self.head + 2..self.head + StandardFlightTelemetry::FRAMED_PACKET_SIZE];
                if let Some(telemetry) = StandardFlightTelemetry::parse(payload_slice) {
                    let frame = self.process_telemetry(
                        telemetry,
                        recv_monotonic_ns,
                        recv_wall_clock_ns,
                    );
                    frames.push(frame);
                    self.head += StandardFlightTelemetry::FRAMED_PACKET_SIZE;
                    continue;
                } else {
                    // Sync bytes present but payload corrupted: advance past sync to resync
                    self.head += 2;
                    self.counters.bytes_discarded += 2;
                    continue;
                }
            }

            // Case 2: Discrete / unframed 86-byte packet check at cursor (for raw radio / Stage 0 fixtures)
            if self.mode != FramingMode::SyncPrefixed {
                let candidate_slice = &self.buffer[self.head..self.head + StandardFlightTelemetry::PACKET_SIZE];
                if let Some(telemetry) = StandardFlightTelemetry::parse(candidate_slice) {
                    if self.mode == FramingMode::Unframed || telemetry.is_candidate_plausible() {
                        let frame = self.process_telemetry(
                            telemetry,
                            recv_monotonic_ns,
                            recv_wall_clock_ns,
                        );
                        frames.push(frame);
                        self.head += StandardFlightTelemetry::PACKET_SIZE;
                        continue;
                    }
                }
            }

            // Case 3: If cursor did not yield a valid packet, search ahead for sync header [0xAA, 0x55]
            if self.mode != FramingMode::Unframed {
                if let Some(pos) = self.buffer[self.head..].windows(2).position(|w| w == [StandardFlightTelemetry::SYNC_BYTE_1, StandardFlightTelemetry::SYNC_BYTE_2]) {
                    if pos > 0 {
                        self.head += pos;
                        self.counters.bytes_discarded += pos as u64;
                        continue;
                    }
                }
            }

            // Case 4: No valid packet at cursor and no sync header ahead: discard 1 byte
            self.head += 1;
            self.counters.bytes_discarded += 1;
        }

        frames
    }

    #[inline]
    fn compact_if_needed(&mut self) {
        if self.head > 0 {
            if self.head >= self.buffer.len() {
                self.buffer.clear();
                self.head = 0;
            } else if self.head >= 4096 {
                self.buffer.drain(..self.head);
                self.head = 0;
            }
        }
    }

    /// Run plausibility checks on the parsed packet, track sequence, gaps and duplicates.
    fn process_telemetry(
        &mut self,
        telemetry: StandardFlightTelemetry,
        monotonic_ns: u64,
        wall_clock_ns: u64,
    ) -> ParsedTelemetryFrame {
        self.seq_counter += 1;
        let seq = self.seq_counter;

        let mut flags = 0u32;
        let mut reasons = Vec::new();

        // 1. Range Limits (per docs/schema.yaml)
        if !(0.0..=120_000.0).contains(&telemetry.pressure) {
            flags |= FLAG_PRESSURE_OUT_OF_BOUNDS;
            reasons.push(format!("pressure out of bounds: {}", telemetry.pressure));
        }
        if !(-40.0..=85.0).contains(&telemetry.temperature) {
            flags |= FLAG_TEMP_OUT_OF_BOUNDS;
            reasons.push(format!("temperature out of bounds: {}", telemetry.temperature));
        }
        if !(-500.0..=50_000.0).contains(&telemetry.computed_altitude) {
            flags |= FLAG_ALT_OUT_OF_BOUNDS;
            reasons.push(format!("computed_altitude out of bounds: {}", telemetry.computed_altitude));
        }
        if !(-900_000_000..=900_000_000).contains(&telemetry.gps_lat) {
            flags |= FLAG_GPS_OUT_OF_BOUNDS;
            reasons.push(format!("gps_lat out of bounds: {}", telemetry.gps_lat));
        }
        if !(-1_800_000_000..=1_800_000_000).contains(&telemetry.gps_lon) {
            flags |= FLAG_GPS_OUT_OF_BOUNDS;
            reasons.push(format!("gps_lon out of bounds: {}", telemetry.gps_lon));
        }
        if telemetry.gps_fix > 32 {
            flags |= FLAG_GPS_FIX_INVALID;
            reasons.push(format!("gps_fix invalid sats count: {}", telemetry.gps_fix));
        }

        // 2. Dynamic Rate-Normalized Jump Limits & Timestamp Continuity
        if let Some(ref last) = self.last_packet {
            if telemetry.timestamp == last.timestamp {
                self.counters.duplicates += 1;
                flags |= FLAG_TIME_DUPLICATE;
                reasons.push(format!("duplicate timestamp detected: {}", telemetry.timestamp));
            } else if telemetry.timestamp < last.timestamp {
                // Out of order or timer rollover
                flags |= FLAG_TIME_BACKWARDS;
                reasons.push(format!("timestamp backwards jump: {} < {}", telemetry.timestamp, last.timestamp));
            } else {
                let dt_ms = telemetry.timestamp - last.timestamp;
                if dt_ms > 1000 {
                    // Nominal rate is 200 ms (5 Hz); >1000 ms indicates a packet gap
                    self.counters.gaps += 1;
                }

                // Rate-normalized jump check across elapsed interval
                let dt_sec = (dt_ms as f32) / 1000.0;
                if dt_sec > 0.0 && dt_sec <= 2.0 {
                    let alt_rate = (telemetry.computed_altitude - last.computed_altitude).abs() / dt_sec;
                    if alt_rate > 1500.0 {
                        // Exceeds Mach 4.5 vertical climb rate
                        flags |= FLAG_ALT_JUMP;
                        reasons.push(format!("excessive vertical climb rate: {:.1} m/s in {} ms", alt_rate, dt_ms));
                    }

                    let vel_rate = (telemetry.vel_z - last.vel_z).abs() / dt_sec;
                    if vel_rate > 500.0 {
                        // Exceeds 50 G net vertical acceleration
                        flags |= FLAG_VEL_JUMP;
                        reasons.push(format!("excessive acceleration rate: {:.1} m/s² in {} ms", vel_rate, dt_ms));
                    }
                }
            }
        }

        let is_plausible = flags == 0;
        if is_plausible {
            self.counters.packets_ok += 1;
        } else {
            self.counters.implausible_packets += 1;
        }

        self.last_packet = Some(telemetry.clone());

        ParsedTelemetryFrame {
            seq,
            host_recv_monotonic_ns: monotonic_ns,
            host_recv_wall_clock_ns: wall_clock_ns,
            telemetry,
            is_plausible,
            plausibility_flags: flags,
            plausibility_reasons: reasons,
        }
    }

    /// Reset internal state and buffers
    pub fn reset(&mut self) {
        self.buffer.clear();
        self.head = 0;
        self.seq_counter = 0;
        self.last_packet = None;
        self.counters = ParserCounters::default();
    }
}
