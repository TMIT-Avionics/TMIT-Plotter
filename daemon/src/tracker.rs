use crate::telemetry::StandardFlightTelemetry;
use serde::{Deserialize, Serialize};

// Plausibility & Anomaly Bitflags
pub const FLAG_PRESSURE_OUT_OF_BOUNDS: u32 = 1 << 0;
pub const FLAG_TEMP_OUT_OF_BOUNDS: u32 = 1 << 1;
pub const FLAG_ALT_OUT_OF_BOUNDS: u32 = 1 << 2;
pub const FLAG_GPS_OUT_OF_BOUNDS: u32 = 1 << 3;
pub const FLAG_GPS_FIX_INVALID: u32 = 1 << 4;
pub const FLAG_TIME_BACKWARDS: u32 = 1 << 5;
pub const FLAG_TIME_DUPLICATE: u32 = 1 << 6;
pub const FLAG_ALT_JUMP: u32 = 1 << 7;
pub const FLAG_VEL_JUMP: u32 = 1 << 8;
pub const FLAG_NAN_OR_INF: u32 = 1 << 9;
pub const FLAG_PACKET_GAP: u32 = 1 << 10;
pub const FLAG_POSITION_OUT_OF_BOUNDS: u32 = 1 << 11;
pub const FLAG_UNRELIABLE: u32 = 1 << 12;

const EARTH_RADIUS_M: f64 = 6_378_137.0;

/// Map plausibility bitflags to human-readable static string literals.
/// Zero heap allocations on hot path.
pub fn explain_flags(flags: u32) -> Vec<&'static str> {
    let mut explanations = Vec::new();
    if (flags & FLAG_PRESSURE_OUT_OF_BOUNDS) != 0 {
        explanations.push("pressure out of bounds");
    }
    if (flags & FLAG_TEMP_OUT_OF_BOUNDS) != 0 {
        explanations.push("temperature out of bounds");
    }
    if (flags & FLAG_ALT_OUT_OF_BOUNDS) != 0 {
        explanations.push("computed_altitude out of bounds");
    }
    if (flags & FLAG_GPS_OUT_OF_BOUNDS) != 0 {
        explanations.push("gps coordinates out of bounds");
    }
    if (flags & FLAG_GPS_FIX_INVALID) != 0 {
        explanations.push("gps_fix invalid sats count");
    }
    if (flags & FLAG_TIME_BACKWARDS) != 0 {
        explanations.push("timestamp backwards jump");
    }
    if (flags & FLAG_TIME_DUPLICATE) != 0 {
        explanations.push("duplicate timestamp detected");
    }
    if (flags & FLAG_ALT_JUMP) != 0 {
        explanations.push("computed_altitude jump rate implausible");
    }
    if (flags & FLAG_VEL_JUMP) != 0 {
        explanations.push("vel_z jump acceleration implausible");
    }
    if (flags & FLAG_NAN_OR_INF) != 0 {
        explanations.push("non-finite (NaN/Inf) field detected");
    }
    if (flags & FLAG_PACKET_GAP) != 0 {
        explanations.push("packet gap detected (>400ms)");
    }
    if (flags & FLAG_POSITION_OUT_OF_BOUNDS) != 0 {
        explanations.push("position out of bounds");
    }
    if (flags & FLAG_UNRELIABLE) != 0 {
        explanations.push("unreliable sample");
    }
    explanations
}

/// Standard atmosphere formula to convert pressure to relative altitude in troposphere.
pub fn pressure_to_altitude_m(pressure_pa: f32, pad_pressure_pa: f32) -> Option<f32> {
    if !pressure_pa.is_finite() || !pad_pressure_pa.is_finite() || pressure_pa <= 0.0 || pad_pressure_pa <= 0.0 {
        return None;
    }
    let ratio = pressure_pa / pad_pressure_pa;
    if ratio <= 0.0 {
        return None;
    }
    let alt = 44330.0 * (1.0 - ratio.powf(0.190263));
    if alt.is_finite() {
        Some(alt)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FlightPhase {
    Pad,
    Boost,
    Coast,
    DrogueDescent,
    MainDescent,
    Landed,
    Unknown,
}

impl FlightPhase {
    pub const fn as_str(&self) -> &'static str {
        match self {
            FlightPhase::Pad => "Pad",
            FlightPhase::Boost => "Boost",
            FlightPhase::Coast => "Coast",
            FlightPhase::DrogueDescent => "DrogueDescent",
            FlightPhase::MainDescent => "MainDescent",
            FlightPhase::Landed => "Landed",
            FlightPhase::Unknown => "Unknown",
        }
    }

    /// Decodes vehicle flight phase from bitmask with fallback to kinematic dynamics.
    /// Bitmask mapping is isolated here so future firmware remappings don't affect tracking engine.
    pub fn from_telemetry(bitmask: u8, telem: &StandardFlightTelemetry) -> Self {
        match bitmask {
            3 => FlightPhase::Pad,
            7 => {
                // In boost vs coast: Boost if active positive thrust acceleration, Coast once burnout occurs
                if telem.accel_z > 5.0 || (telem.vel_z < 50.0 && telem.accel_z > 0.0) {
                    FlightPhase::Boost
                } else {
                    FlightPhase::Coast
                }
            }
            15 => FlightPhase::DrogueDescent,
            31 => FlightPhase::MainDescent,
            63 => FlightPhase::Landed,
            _ => {
                // Kinematic Fallback if bitmask is remapped or zero
                if telem.position_z < 2.0 && telem.vel_z.abs() < 1.0 {
                    FlightPhase::Pad
                } else if telem.accel_z > 15.0 && telem.vel_z > 5.0 {
                    FlightPhase::Boost
                } else if telem.vel_z > 2.0 && telem.accel_z <= 5.0 {
                    FlightPhase::Coast
                } else if telem.vel_z <= -10.0 {
                    FlightPhase::DrogueDescent
                } else if telem.vel_z < -1.0 && telem.vel_z > -10.0 {
                    FlightPhase::MainDescent
                } else if telem.position_z < 10.0 && telem.vel_z.abs() < 1.0 {
                    FlightPhase::Landed
                } else {
                    FlightPhase::Unknown
                }
            }
        }
    }
}

/// Pad GPS reference accumulator (View A to View B bridge)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PadGpsReference {
    pub lat_deg: f64,
    pub lon_deg: f64,
    pub alt_m: f32,
    pub pressure_pa: f32,
    pub sample_count: usize,
    pub is_locked: bool,
}

impl Default for PadGpsReference {
    fn default() -> Self {
        Self {
            lat_deg: 0.0,
            lon_deg: 0.0,
            alt_m: 0.0,
            pressure_pa: 101325.0,
            sample_count: 0,
            is_locked: false,
        }
    }
}

impl PadGpsReference {
    pub fn update(&mut self, lat: f64, lon: f64, alt: f32, pressure: f32, is_on_pad: bool) {
        if self.is_locked {
            return;
        }

        let has_gps = lat.abs() > 0.0001 && lon.abs() > 0.0001 && lat.is_finite() && lon.is_finite();
        let has_pressure = pressure.is_finite() && (50_000.0..=115_000.0).contains(&pressure);

        if is_on_pad {
            if has_gps {
                self.sample_count += 1;
                let n = self.sample_count as f64;
                self.lat_deg += (lat - self.lat_deg) / n;
                self.lon_deg += (lon - self.lon_deg) / n;
                self.alt_m += (alt - self.alt_m) / (self.sample_count as f32);
            }
            if has_pressure {
                if self.pressure_pa == 101325.0 && self.sample_count <= 1 {
                    self.pressure_pa = pressure;
                } else {
                    self.pressure_pa += (pressure - self.pressure_pa) * 0.1;
                }
            }
        } else if !is_on_pad && self.sample_count > 0 {
            // Once liftoff occurs, lock the pad GPS reference so it stays fixed throughout flight
            self.is_locked = true;
        } else if !is_on_pad && self.sample_count == 0 && has_gps {
            // If log started in-flight without pad phase, lock to first valid fix (both lat and lon)
            self.lat_deg = lat;
            self.lon_deg = lon;
            self.alt_m = alt;
            if has_pressure {
                self.pressure_pa = pressure;
            }
            self.sample_count = 1;
            self.is_locked = true;
        }
    }

    /// Converts geodetic (lat, lon, alt) to local ENU metres relative to pad origin
    pub fn geodetic_to_local_enu(&self, lat: f64, lon: f64, alt: f32) -> Option<[f32; 3]> {
        if self.sample_count == 0 {
            return None;
        }

        let d_lat_rad = (lat - self.lat_deg).to_radians();
        let d_lon_rad = (lon - self.lon_deg).to_radians();
        let lat_avg_rad = self.lat_deg.to_radians();

        let x = (d_lon_rad * lat_avg_rad.cos() * EARTH_RADIUS_M) as f32;
        let y = (d_lat_rad * EARTH_RADIUS_M) as f32;
        let z = alt - self.alt_m;

        Some([x, y, z])
    }
}

/// Output Tracked State for rendering, analysis and antenna steering.
/// Fixed size with zero dynamic heap allocations on the hot path.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrackedState {
    pub seq: u64,
    pub time_s: f64,
    pub position: [f32; 3],          // Canonical [pos_x, pos_y, pos_z] (Local ENU metres)
    pub velocity: [f32; 3],          // Canonical [vel_x, vel_y, vel_z] (Local ENU m/s)
    pub phase: FlightPhase,          // Pad, Boost, Coast, Drogue, Main, Landed
    pub is_plausible: bool,
    pub plausibility_flags: u32,
    pub can_extrapolate: bool,       // false if flagged implausible, duplicate, backwards or non-finite
    // Comparative anchor metrics (View A & Barometer vs Canonical Track)
    pub gps_lat: f64,
    pub gps_lon: f64,
    pub gps_fix: u8,
    pub gps_local_enu: Option<[f32; 3]>,
    pub gps_residual_2d_m: Option<f32>,
    pub baro_alt_diff_m: Option<f32>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct TrackerCounters {
    pub total_packets: u64,
    pub plausible_packets: u64,
    pub implausible_packets: u64,
    pub duplicates: u64,
    pub backwards_timestamps: u64,
    pub gaps: u64,
}

pub struct DirectTracker {
    pad_gps: PadGpsReference,
    last_valid_state: Option<TrackedState>,
    last_timestamp_ms: Option<u32>,
    last_telem: Option<StandardFlightTelemetry>,
    seq_counter: u64,
    pub counters: TrackerCounters,
}

impl Default for DirectTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl DirectTracker {
    pub fn new() -> Self {
        Self {
            pad_gps: PadGpsReference::default(),
            last_valid_state: None,
            last_timestamp_ms: None,
            last_telem: None,
            seq_counter: 0,
            counters: TrackerCounters::default(),
        }
    }

    pub fn pad_gps_ref(&self) -> &PadGpsReference {
        &self.pad_gps
    }

    pub fn set_pad_gps_ref(&mut self, pad_ref: PadGpsReference) {
        self.pad_gps = pad_ref;
    }

    /// Process a telemetry packet, audit plausibility, derive flight phase, and output canonical TrackedState.
    /// Operates with zero heap allocations on the hot path.
    pub fn process_packet(&mut self, telem: StandardFlightTelemetry) -> TrackedState {
        self.seq_counter += 1;
        self.counters.total_packets += 1;

        let mut flags = 0u32;

        // 1. Check finiteness (NaN / Inf protection) on all float fields
        if !telem.time_s.is_finite()
            || !telem.lat.is_finite()
            || !telem.lon.is_finite()
            || !telem.pressure.is_finite()
            || !telem.temperature.is_finite()
            || !telem.imu_accel_x.is_finite()
            || !telem.imu_accel_y.is_finite()
            || !telem.imu_accel_z.is_finite()
            || !telem.accel_x.is_finite()
            || !telem.accel_y.is_finite()
            || !telem.accel_z.is_finite()
            || !telem.computed_altitude.is_finite()
            || !telem.vel_x.is_finite()
            || !telem.vel_y.is_finite()
            || !telem.vel_z.is_finite()
            || !telem.position_x.is_finite()
            || !telem.position_y.is_finite()
            || !telem.position_z.is_finite()
            || !telem.gyro_x.is_finite()
            || !telem.gyro_y.is_finite()
            || !telem.gyro_z.is_finite()
        {
            flags |= FLAG_NAN_OR_INF;
        }

        // 2. Range plausibility checks per Stage 0 Field Dictionary
        if !(0.0..=120_000.0).contains(&telem.pressure) {
            flags |= FLAG_PRESSURE_OUT_OF_BOUNDS;
        }
        if !(-40.0..=85.0).contains(&telem.temperature) {
            flags |= FLAG_TEMP_OUT_OF_BOUNDS;
        }
        if !(-500.0..=50_000.0).contains(&telem.computed_altitude) {
            flags |= FLAG_ALT_OUT_OF_BOUNDS;
        }
        if !(-900_000_000..=900_000_000).contains(&telem.gps_lat) {
            flags |= FLAG_GPS_OUT_OF_BOUNDS;
        }
        if !(-1_800_000_000..=1_800_000_000).contains(&telem.gps_lon) {
            flags |= FLAG_GPS_OUT_OF_BOUNDS;
        }
        if telem.gps_fix > 32 {
            flags |= FLAG_GPS_FIX_INVALID;
        }
        if !(-100_000.0..=100_000.0).contains(&telem.position_x)
            || !(-100_000.0..=100_000.0).contains(&telem.position_y)
            || !(-500.0..=50_000.0).contains(&telem.position_z)
        {
            flags |= FLAG_POSITION_OUT_OF_BOUNDS;
        }

        // 3. Continuity & rate-normalized jump checks
        if let Some(last_ts) = self.last_timestamp_ms {
            if telem.timestamp == last_ts {
                self.counters.duplicates += 1;
                flags |= FLAG_TIME_DUPLICATE;
            } else if telem.timestamp < last_ts {
                self.counters.backwards_timestamps += 1;
                flags |= FLAG_TIME_BACKWARDS;
            } else {
                let dt_ms = telem.timestamp - last_ts;
                if dt_ms > 400 {
                    // Nominal downlink interval is 200 ms; >400 ms marks a packet gap
                    self.counters.gaps += 1;
                    flags |= FLAG_PACKET_GAP;
                }

                if let Some(ref last) = self.last_telem {
                    let dt_sec = (dt_ms as f32) / 1000.0;
                    if dt_sec > 0.0 && dt_sec <= 2.0 {
                        let alt_rate = (telem.computed_altitude - last.computed_altitude).abs() / dt_sec;
                        if alt_rate > 1500.0 {
                            flags |= FLAG_ALT_JUMP;
                        }

                        let vel_jump = (telem.vel_z - last.vel_z).abs() / dt_sec;
                        if vel_jump > 600.0 {
                            flags |= FLAG_VEL_JUMP;
                        }
                    }
                }
            }
        }

        let is_plausible = flags == 0 || (flags == FLAG_PACKET_GAP);
        if is_plausible {
            self.counters.plausible_packets += 1;
        } else {
            self.counters.implausible_packets += 1;
            flags |= FLAG_UNRELIABLE;
        }

        // 4. Derive Flight Phase
        let phase = FlightPhase::from_telemetry(telem.bitmask, &telem);

        // 5. Update Pad GPS Reference
        if telem.gps_fix >= 4 && is_plausible {
            self.pad_gps.update(
                telem.lat,
                telem.lon,
                telem.computed_altitude,
                telem.pressure,
                phase == FlightPhase::Pad,
            );
        }

        // 6. Comparative Anchor Metrics (View A & Baro vs Canonical Track)
        let has_valid_gps = telem.gps_fix >= 4
            && telem.lat.is_finite()
            && telem.lon.is_finite()
            && telem.lat.abs() > 0.0001
            && telem.lon.abs() > 0.0001;

        let (gps_local_enu, gps_residual_2d_m) = if has_valid_gps {
            if let Some(enu) = self.pad_gps.geodetic_to_local_enu(telem.lat, telem.lon, telem.computed_altitude) {
                let dx = enu[0] - telem.position_x;
                let dy = enu[1] - telem.position_y;
                let r2d = (dx * dx + dy * dy).sqrt();
                (Some(enu), Some(r2d))
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

        let baro_alt_diff_m = pressure_to_altitude_m(telem.pressure, self.pad_gps.pressure_pa)
            .map(|baro_alt| (baro_alt - telem.position_z).abs());

        let can_extrapolate = is_plausible
            && (flags & (FLAG_TIME_DUPLICATE | FLAG_TIME_BACKWARDS | FLAG_NAN_OR_INF)) == 0;

        // 7. Tracked State exact match (Acceptance criterion: exact match, no math beyond bookkeeping)
        let state = TrackedState {
            seq: self.seq_counter,
            time_s: telem.time_s,
            position: [telem.position_x, telem.position_y, telem.position_z],
            velocity: [telem.vel_x, telem.vel_y, telem.vel_z],
            phase,
            is_plausible,
            plausibility_flags: flags,
            can_extrapolate,
            gps_lat: telem.lat,
            gps_lon: telem.lon,
            gps_fix: telem.gps_fix,
            gps_local_enu,
            gps_residual_2d_m,
            baro_alt_diff_m,
        };

        // Guard against out-of-order and duplicate packets desynchronizing jump rate calculation
        if (flags & (FLAG_TIME_BACKWARDS | FLAG_TIME_DUPLICATE)) == 0 {
            self.last_timestamp_ms = Some(telem.timestamp);
            self.last_telem = Some(telem);
        }

        if can_extrapolate {
            self.last_valid_state = Some(state.clone());
        }

        state
    }
}
