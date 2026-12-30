# Standard Flight Telemetry - Field Dictionary

Packet Size: **86 bytes** | Endianness: **Little Endian** | Nominal Rate: **~5 Hz** (Sparse samples, downlink tuned against packet loss; onboard sampling is high-rate instantaneous snapshot).

| # | Field | Type | Unit | Axes / Reference Frame | Valid Range | Source | Rate | UI Usage |
|---|-------|------|------|------------------------|-------------|--------|------|----------|
| 1 | `timestamp` | `u32` | `ms` | Monotonic time since boot | [0, 2^32 - 1] | Onboard Clock | 5 Hz (instantaneous) | TelemetryStrip, Plots X-axis |
| 2 | `bitmask` | `u8` | bit flags | Bitfield indicating sensor on/off status (1 = ON/healthy, 0 = OFF/failed) | [0, 255] | Onboard Health Monitor | 5 Hz | TelemetryStrip (Sensor Status) |
| 3 | `pressure` | `f32` | `Pa` | Atmospheric ambient pressure | [0, 120000] Pa | Barometer Sensor | 5 Hz | TelemetryStrip, Env Plot |
| 4 | `temperature` | `f32` | `°C` | Ambient/board temperature | [-40, 85] °C | Temperature Sensor | 5 Hz | TelemetryStrip |
| 5 | `imu_accel_x` | `f32` | `m/s²` (or G) | Primary IMU Body X | [-160, 160] m/s² | Primary IMU Sensor | 5 Hz | TelemetryStrip (IMU X) |
| 6 | `imu_accel_y` | `f32` | `m/s²` (or G) | Primary IMU Body Y | [-160, 160] m/s² | Primary IMU Sensor | 5 Hz | TelemetryStrip (IMU Y) |
| 7 | `imu_accel_z` | `f32` | `m/s²` (or G) | Primary IMU Body Z | [-160, 160] m/s² | Primary IMU Sensor | 5 Hz | TelemetryStrip (IMU Z) |
| 8 | `accel_x` | `f32` | `m/s²` (or G) | Secondary/High-G Accelerometer X | [-1000, 1000] m/s² | Secondary Accelerometer Sensor | 5 Hz | TelemetryStrip (Accel X) |
| 9 | `accel_y` | `f32` | `m/s²` (or G) | Secondary/High-G Accelerometer Y | [-1000, 1000] m/s² | Secondary Accelerometer Sensor | 5 Hz | TelemetryStrip (Accel Y) |
| 10 | `accel_z` | `f32` | `m/s²` (or G) | Secondary/High-G Accelerometer Z | [-1000, 1000] m/s² | Secondary Accelerometer Sensor | 5 Hz | TelemetryStrip, Dynamics Plot |
| 11 | `computed_altitude` | `f32` | `m` | Altitude relative to MSL (Mean Sea Level) | [-500, 50000] m | Onboard EKF Math | 5 Hz | TelemetryStrip, Dynamics Plot, Normal Geographic Map |
| 12 | `gps_lat` | `i32` | `deg * 1e7` | Geodetic latitude (WGS84) | [-900000000, 900000000] | GPS Receiver | 5 Hz | IntegratedMap (Normal Geographic Map) |
| 13 | `gps_lon` | `i32` | `deg * 1e7` | Geodetic longitude (WGS84) | [-1800000000, 1800000000] | GPS Receiver | 5 Hz | IntegratedMap (Normal Geographic Map) |
| 14 | `gps_fix` | `u8` | count | Satellite count (number of visible/tracked satellites) | [0, 32] | GPS Receiver | 5 Hz | TelemetryStrip (Fix / Sats) |
| 15 | `vel_x` | `f32` | `m/s` | Local Earth frame ENU (East) | [-2000, 2000] m/s | Onboard EKF Math | 5 Hz | Local-frame Map (Future) |
| 16 | `vel_y` | `f32` | `m/s` | Local Earth frame ENU (North) | [-2000, 2000] m/s | Onboard EKF Math | 5 Hz | Local-frame Map (Future) |
| 17 | `vel_z` | `f32` | `m/s` | Local Earth frame ENU (Up) | [-2000, 2000] m/s | Onboard EKF Math | 5 Hz | Local-frame Map, Dynamics Plot |
| 18 | `position_x` | `f32` | `m` | Local Earth frame ENU (East relative to pad origin) | [-100000, 100000] m | Onboard EKF Math | 5 Hz | TelemetryStrip, Antenna Tracking Map |
| 19 | `position_y` | `f32` | `m` | Local Earth frame ENU (North relative to pad origin) | [-100000, 100000] m | Onboard EKF Math | 5 Hz | TelemetryStrip, Antenna Tracking Map |
| 20 | `position_z` | `f32` | `m` | Local Earth frame ENU (Up height relative to pad origin) | [-500, 50000] m | Onboard EKF Math | 5 Hz | TelemetryStrip, Antenna Tracking Map |
| 21 | `gyro_x` | `f32` | `deg/s` | Rocket Body Roll/Pitch/Yaw | [-2000, 2000] deg/s | Gyro Sensor | 5 Hz | TelemetryStrip (Gyro X) |
| 22 | `gyro_y` | `f32` | `deg/s` | Rocket Body Roll/Pitch/Yaw | [-2000, 2000] deg/s | Gyro Sensor | 5 Hz | TelemetryStrip (Gyro Y) |
| 23 | `gyro_z` | `f32` | `deg/s` | Rocket Body Roll/Pitch/Yaw | [-2000, 2000] deg/s | Gyro Sensor | 5 Hz | TelemetryStrip (Gyro Z) |

## Derived Fields (Exposed to UI & Deserializer)
| Field | Type | Unit | Formula | UI Usage |
|-------|------|------|---------|----------|
| `time_s` | `f64` | `s` | `timestamp / 1000.0` | Primary time coordinate for 2D charts (uPlot) |
| `lat` | `f64` | `deg` | `gps_lat / 10000000.0` | WGS84 decimal degrees for geographic map (DeckGL / MapLibre) |
| `lon` | `f64` | `deg` | `gps_lon / 10000000.0` | WGS84 decimal degrees for geographic map (DeckGL / MapLibre) |

## Reference Frame & Map Conventions
1. **Local Frame**: ENU (East-North-Up), Cartesian with origin `(0, 0, 0)` situated on the launch pad.
2. **Antenna Tracking Map View**: Uses local coordinates (`position_x`, `position_y`, `position_z`). The vertical axis `position_z` is the height directly above the pad ground antenna reference.
3. **Normal Geographic Map View**: Uses global coordinates (`lat`, `lon` in decimal degrees) paired with `computed_altitude` (altitude relative to MSL).
4. **Pad Wait Time**: Unknown and variable; the system must not assume or hardcode a pad countdown duration.
5. **Framing & Ingestion**: Discrete packets are 86 bytes. Stream transport (UART) prepends `0xAA 0x55` sync bytes (88 bytes total) with sliding window resynchronization.
6. **Float Sanitization**: All IEEE-754 floats are checked for finiteness; `NaN` and `Inf` are sanitized to `0.0` to preserve JSON serialization.
