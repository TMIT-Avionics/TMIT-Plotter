use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StandardFlightTelemetry {
    pub timestamp: u32,
    pub time_s: f64,
    pub bitmask: u8,
    pub pressure: f32,
    pub temperature: f32,
    
    // IMU Accelerometer
    pub imu_accel_x: f32,
    pub imu_accel_y: f32,
    pub imu_accel_z: f32,
    
    // Processed/Net Accelerometer
    pub accel_x: f32,
    pub accel_y: f32,
    pub accel_z: f32,
    
    pub computed_altitude: f32,
    
    pub gps_lat: i32,
    pub gps_lon: i32,
    pub lat: f64,
    pub lon: f64,
    pub gps_fix: u8,
    
    // Velocity
    pub vel_x: f32,
    pub vel_y: f32,
    pub vel_z: f32,
    
    // Position (Local frame)
    pub position_x: f32,
    pub position_y: f32,
    pub position_z: f32,
    
    // Gyro
    pub gyro_x: f32,
    pub gyro_y: f32,
    pub gyro_z: f32,
}

#[inline]
fn sanitize_f32(val: f32) -> f32 {
    if val.is_finite() {
        val
    } else {
        0.0
    }
}

#[inline]
fn read_u32_le(buf: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]])
}

#[inline]
fn read_i32_le(buf: &[u8], offset: usize) -> i32 {
    i32::from_le_bytes([buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]])
}

#[inline]
fn read_f32_le(buf: &[u8], offset: usize) -> f32 {
    sanitize_f32(f32::from_le_bytes([buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]]))
}

impl StandardFlightTelemetry {
    pub const PACKET_SIZE: usize = 86;
    pub const SYNC_BYTE_1: u8 = 0xAA;
    pub const SYNC_BYTE_2: u8 = 0x55;
    pub const FRAMED_PACKET_SIZE: usize = Self::PACKET_SIZE + 2; // 88 bytes with wire sync header

    /// Parses an 86-byte slice into StandardFlightTelemetry.
    /// Completely panic-free: uses zero unwrap calls and sanitizes all floating point values.
    pub fn parse(buf: &[u8]) -> Option<Self> {
        if buf.len() < Self::PACKET_SIZE {
            return None;
        }

        let timestamp = read_u32_le(buf, 0);
        let bitmask = buf[4];
        let pressure = read_f32_le(buf, 5);
        let temperature = read_f32_le(buf, 9);

        let imu_accel_x = read_f32_le(buf, 13);
        let imu_accel_y = read_f32_le(buf, 17);
        let imu_accel_z = read_f32_le(buf, 21);

        let accel_x = read_f32_le(buf, 25);
        let accel_y = read_f32_le(buf, 29);
        let accel_z = read_f32_le(buf, 33);

        let computed_altitude = read_f32_le(buf, 37);

        let gps_lat = read_i32_le(buf, 41);
        let gps_lon = read_i32_le(buf, 45);
        let gps_fix = buf[49];

        let vel_x = read_f32_le(buf, 50);
        let vel_y = read_f32_le(buf, 54);
        let vel_z = read_f32_le(buf, 58);

        let position_x = read_f32_le(buf, 62);
        let position_y = read_f32_le(buf, 66);
        let position_z = read_f32_le(buf, 70);

        let gyro_x = read_f32_le(buf, 74);
        let gyro_y = read_f32_le(buf, 78);
        let gyro_z = read_f32_le(buf, 82);

        Some(Self {
            timestamp,
            time_s: (timestamp as f64) / 1000.0,
            bitmask,
            pressure,
            temperature,
            imu_accel_x,
            imu_accel_y,
            imu_accel_z,
            accel_x,
            accel_y,
            accel_z,
            computed_altitude,
            gps_lat,
            gps_lon,
            lat: (gps_lat as f64) / 10_000_000.0,
            lon: (gps_lon as f64) / 10_000_000.0,
            gps_fix,
            vel_x,
            vel_y,
            vel_z,
            position_x,
            position_y,
            position_z,
            gyro_x,
            gyro_y,
            gyro_z,
        })
    }

    /// Basic structural plausibility check for candidate packets from unvalidated or unframed byte streams.
    /// Returns true if all critical fields fall within physical flight bounds defined in schema.yaml.
    pub fn is_candidate_plausible(&self) -> bool {
        (0.0..=150_000.0).contains(&self.pressure)
            && (-100.0..=150.0).contains(&self.temperature)
            && (-1000.0..=100_000.0).contains(&self.computed_altitude)
            && (-900_000_000..=900_000_000).contains(&self.gps_lat)
            && (-1_800_000_000..=1_800_000_000).contains(&self.gps_lon)
            && self.gps_fix <= 64
            && (-2000.0..=2000.0).contains(&self.imu_accel_x)
            && (-2000.0..=2000.0).contains(&self.imu_accel_y)
            && (-2000.0..=2000.0).contains(&self.imu_accel_z)
            && (-5000.0..=5000.0).contains(&self.accel_x)
            && (-5000.0..=5000.0).contains(&self.accel_y)
            && (-5000.0..=5000.0).contains(&self.accel_z)
            && (-10_000.0..=10_000.0).contains(&self.gyro_x)
            && (-10_000.0..=10_000.0).contains(&self.gyro_y)
            && (-10_000.0..=10_000.0).contains(&self.gyro_z)
    }

    /// Finds and parses the next frame from a raw byte stream.
    /// Supports both sync-prefixed streams (0xAA 0x55) and discrete unframed packets.
    /// Returns the parsed telemetry and the number of bytes consumed up to frame end.
    pub fn find_frame_in_stream(stream: &[u8]) -> Option<(Self, usize)> {
        if stream.len() < Self::PACKET_SIZE {
            return None;
        }

        // 1. Sliding window search for sync-word framed packets [0xAA, 0x55, <86 payload>]
        if stream.len() >= Self::FRAMED_PACKET_SIZE {
            for i in 0..=stream.len() - Self::FRAMED_PACKET_SIZE {
                if stream[i] == Self::SYNC_BYTE_1 && stream[i + 1] == Self::SYNC_BYTE_2 {
                    if let Some(pkt) = Self::parse(&stream[i + 2..i + Self::FRAMED_PACKET_SIZE]) {
                        return Some((pkt, i + Self::FRAMED_PACKET_SIZE));
                    }
                }
            }
        }

        // 2. Direct unframed packet fallback
        Self::parse(stream).map(|pkt| (pkt, Self::PACKET_SIZE))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn verify_fixture(fixture_name: &str) {
        let fixture_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
        let bin_path = fixture_dir.join(format!("{}.bin", fixture_name));
        let oracle_path = fixture_dir.join(format!("{}_oracle.jsonl", fixture_name));

        let bin_data = fs::read(&bin_path).unwrap_or_else(|_| panic!("Read {}.bin", fixture_name));
        let oracle_content = fs::read_to_string(&oracle_path).unwrap_or_else(|_| panic!("Read {}_oracle.jsonl", fixture_name));
        let oracle_lines: Vec<&str> = oracle_content.lines().collect();

        let count = bin_data.len() / StandardFlightTelemetry::PACKET_SIZE;
        assert_eq!(count, oracle_lines.len(), "Count mismatch in {}", fixture_name);

        for i in 0..count {
            let offset = i * StandardFlightTelemetry::PACKET_SIZE;
            let slice = &bin_data[offset..offset + StandardFlightTelemetry::PACKET_SIZE];
            let parsed = StandardFlightTelemetry::parse(slice).expect("Must parse valid packet");

            let oracle_val: serde_json::Value =
                serde_json::from_str(oracle_lines[i]).expect("Parse oracle json");

            assert_eq!(parsed.timestamp, oracle_val["timestamp"].as_u64().unwrap() as u32);
            assert_eq!(parsed.bitmask, oracle_val["bitmask"].as_u64().unwrap() as u8);
            assert_eq!(parsed.gps_lat, oracle_val["gps_lat"].as_i64().unwrap() as i32);
            assert_eq!(parsed.gps_lon, oracle_val["gps_lon"].as_i64().unwrap() as i32);
            assert_eq!(parsed.gps_fix, oracle_val["gps_fix"].as_u64().unwrap() as u8);
        }
    }

    #[test]
    fn test_deserialize_all_fixtures() {
        let fixtures = [
            "flight_clean",
            "flight_packet_loss",
            "flight_out_of_order",
            "flight_stuck_sensors",
            "flight_extreme_dynamics",
            "flight_pad_idle",
            "flight_post_landing",
        ];
        for f in fixtures {
            verify_fixture(f);
        }
    }

    #[test]
    fn test_nan_infinity_sanitization() {
        let mut buf = vec![0u8; StandardFlightTelemetry::PACKET_SIZE];
        // Inject NaN into pressure (offset 5..9)
        let nan_bytes = f32::NAN.to_le_bytes();
        buf[5..9].copy_from_slice(&nan_bytes);

        // Inject Infinity into computed_altitude (offset 37..41)
        let inf_bytes = f32::INFINITY.to_le_bytes();
        buf[37..41].copy_from_slice(&inf_bytes);

        // Inject -Infinity into gyro_z (offset 82..86)
        let neg_inf_bytes = f32::NEG_INFINITY.to_le_bytes();
        buf[82..86].copy_from_slice(&neg_inf_bytes);

        let parsed = StandardFlightTelemetry::parse(&buf).expect("Parse sanitized packet");
        assert_eq!(parsed.pressure, 0.0);
        assert_eq!(parsed.computed_altitude, 0.0);
        assert_eq!(parsed.gyro_z, 0.0);

        // Verify JSON serialization succeeds without Error("float is NaN")
        let json = serde_json::to_string(&parsed).expect("Serialize sanitized JSON");
        assert!(json.contains("\"pressure\":0.0"));
    }

    #[test]
    fn test_stream_framing_recovery() {
        let clean_pkt = vec![0x42u8; StandardFlightTelemetry::PACKET_SIZE];
        let mut stream = Vec::new();

        // 1. Add garbage noise bytes
        stream.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02]);

        // 2. Add sync-prefixed valid packet
        stream.push(StandardFlightTelemetry::SYNC_BYTE_1);
        stream.push(StandardFlightTelemetry::SYNC_BYTE_2);
        stream.extend_from_slice(&clean_pkt);

        // 3. Add trailing noise
        stream.extend_from_slice(&[0x99, 0x88]);

        let (parsed, consumed) = StandardFlightTelemetry::find_frame_in_stream(&stream)
            .expect("Must recover framed packet");

        assert_eq!(consumed, 6 + StandardFlightTelemetry::FRAMED_PACKET_SIZE);
        assert_eq!(parsed.bitmask, 0x42);
    }

    #[test]
    fn test_fuzz_arbitrary_byte_slices() {
        // Fuzz parse with arbitrary byte buffers of varying lengths
        for len in 0..100 {
            let buf = vec![0xFFu8; len];
            let _ = StandardFlightTelemetry::parse(&buf);
            let _ = StandardFlightTelemetry::find_frame_in_stream(&buf);
        }
    }
}
