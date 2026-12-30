# Stage 4A: Direct Tracker Design Specification

**Document**: `docs/tracking-design.md`  
**Status**: DRAFT (Awaiting User Approval)  
**Scope**: Standard Flight Telemetry (86-byte, 5 Hz), flight mode only. Strict compliance with Stage 0 Field Dictionary; no guessing of OPEN items.

---

## 1. Overview & Architectural Goal

The **Direct Tracker** ingests parsed `StandardFlightTelemetry` frames and produces a deterministic `TrackedState` per incoming packet. This tier adds **zero speculative physics or filtering math beyond bookkeeping**:
1. It uses the packet's own `position_xyz` and `vel_xyz` (computed by the onboard EKF in local ENU frame) as the canonical track.
2. It outputs one clean state per packet for downstream consumption. Smooth visualization is delegated to the frontend/map renderer via inter-packet extrapolation.
3. GPS coordinates (`lat`, `lon`) and `computed_altitude` are used strictly to **anchor and verify** the track; they do not drive or overwrite it.

---

## 2. Coordinate Frames & Reference Systems

### 2.1 Onboard EKF Vectors (`position_xyz`, `vel_xyz`)
- **Frame**: Local Earth **ENU (East-North-Up)** Cartesian coordinate system relative to the launch pad origin $(0, 0, 0)$.
  - $+X$: East along local tangent plane (metres).
  - $+Y$: North along local tangent plane (metres).
  - $+Z$: Upward vertical displacement above the pad ground antenna reference (metres).
- **View B (Antenna Tracking / Local Map)**: Displays `(position_x, position_y, position_z)` directly in its native ENU coordinates.

### 2.2 Acceleration Frame Analysis (Why Acceleration Does Not Drive the Track)
- Stage 0 identifies `imu_accel_xyz` as primary IMU **Body frame** and `accel_xyz` as secondary/high-G **Body/sensor frame**.
- The downlink does **not** include attitude orientation (neither quaternions nor Euler angles; only angular rates `gyro_xyz` are transmitted).
- Transforming body acceleration into the local ENU frame without orientation is mathematically impossible without speculative integration.
- **Rule**: In accordance with the Stage 0 contract ("do not guess OPEN items"), acceleration is **never** used to integrate or extrapolate position/velocity. The track is driven strictly by the packet's own `position_xyz` and `vel_xyz`.

### 2.3 Global Geodetic Frame & Pad GPS Averaging (View A vs View B)
- **View A (Normal Geographic Map)**: Uses global geodetic coordinates (`lat`, `lon` in WGS84 decimal degrees) and MSL `computed_altitude`.
- **Pad GPS Averaging**: During the `PAD` flight phase (when the vehicle is stationary prior to liftoff), valid GPS fixes (`gps_fix >= 4`, `lat != 0`, `lon != 0`) are accumulated into a running average:
  $$\bar{\text{lat}}_{\text{pad}} = \frac{1}{N} \sum \text{lat}_i, \quad \bar{\text{lon}}_{\text{pad}} = \frac{1}{N} \sum \text{lon}_i, \quad \bar{\text{alt}}_{\text{pad}} = \frac{1}{N} \sum \text{computed\_altitude}_i$$
- **Local Metres Conversion (Equirectangular Projection around Pad)**:
  For comparative audit between View A (GPS) and View B (onboard EKF track) within the rocket's regional domain ($< 50\text{ km}$):
  $$\Delta x_{\text{gps}} = (\text{lon} - \bar{\text{lon}}_{\text{pad}}) \cdot \frac{\pi}{180} \cdot R_E \cdot \cos(\bar{\text{lat}}_{\text{pad}})$$
  $$\Delta y_{\text{gps}} = (\text{lat} - \bar{\text{lat}}_{\text{pad}}) \cdot \frac{\pi}{180} \cdot R_E$$
  $$\Delta z_{\text{alt}} = \text{computed\_altitude} - \bar{\text{alt}}_{\text{pad}}$$
  where $R_E = 6,378,137\text{ m}$ (WGS84 equatorial radius).
- **Residual Tracking**: The tracker calculates radial distance $\delta_{\text{gps}} = \sqrt{(\Delta x_{\text{gps}} - position_x)^2 + (\Delta y_{\text{gps}} - position_y)^2}$ and vertical error $\delta_z = |\Delta z_{\text{alt}} - position_z|$ as diagnostic verification metrics.

---

## 3. The 23 Telemetry Fields: Usage & Plausibility Matrix

Every field in the 86-byte packet is audited against its Stage 0 definition. Because the packet carries no transport checksum, every field passes through the plausibility layer prior to state generation:

| # | Field | Type | Unit | Plausibility Range | Direct Tracker Usage |
|---|---|---|---|---|---|
| 1 | `timestamp` | `u32` | ms | Monotonic $[0, 2^{32}-1]$ | Time base. Converted to `time_s = timestamp / 1000.0`. Drives $dt$ step calculation. |
| 2 | `bitmask` | `u8` | bitfield | $[0, 255]$ | Decodes flight phase (Pad, Boost, Coast, Drogue, Main, Landed) & sensor power health. |
| 3 | `pressure` | `f32` | Pa | $[0.0, 120,000.0]$ | Checked for NaN/bounds. Evaluated against standard atmosphere to cross-check altitude. |
| 4 | `temperature` | `f32` | °C | $[-40.0, 85.0]$ | Checked for NaN/bounds. Recorded for environmental health status; does not affect track. |
| 5 | `imu_accel_x` | `f32` | m/s² | $[-160.0, 160.0]$ | Primary IMU Body X. Passed through for display; not integrated (frame unoriented). |
| 6 | `imu_accel_y` | `f32` | m/s² | $[-160.0, 160.0]$ | Primary IMU Body Y. Passed through for display; not integrated. |
| 7 | `imu_accel_z` | `f32` | m/s² | $[-160.0, 160.0]$ | Primary IMU Body Z. Passed through for display; cross-checks liftoff dynamics. |
| 8 | `accel_x` | `f32` | m/s² | $[-1000.0, 1000.0]$ | High-G Body X. Passed through for telemetry strip; not integrated. |
| 9 | `accel_y` | `f32` | m/s² | $[-1000.0, 1000.0]$ | High-G Body Y. Passed through for telemetry strip; not integrated. |
| 10 | `accel_z` | `f32` | m/s² | $[-1000.0, 1000.0]$ | High-G Body Z. Used to distinguish Boost ($accel_z > 0$) from Coast ($accel_z \le 0$) at burnout. |
| 11 | `computed_altitude`| `f32` | m | $[-500.0, 50,000.0]$ | MSL altitude. Anchors View A and verifies barometric height above pad $(\Delta z_{\text{alt}})$. |
| 12 | `gps_lat` | `i32` | deg $\cdot 10^7$ | $[-900\text{M}, 900\text{M}]$ | Scaled to decimal degrees. Updates pad average (when on pad) and computes $\Delta y_{\text{gps}}$. |
| 13 | `gps_lon` | `i32` | deg $\cdot 10^7$ | $[-1800\text{M}, 1800\text{M}]$| Scaled to decimal degrees. Updates pad average (when on pad) and computes $\Delta x_{\text{gps}}$. |
| 14 | `gps_fix` | `u8` | count | $[0, 32]$ | Validates GPS data. GPS checks and pad averaging require $gps\_fix \ge 4$ (3D lock). |
| 15 | `vel_x` | `f32` | m/s | $[-2000.0, 2000.0]$ | Populates canonical East velocity $V_x$ in tracked state. |
| 16 | `vel_y` | `f32` | m/s | $[-2000.0, 2000.0]$ | Populates canonical North velocity $V_y$ in tracked state. |
| 17 | `vel_z` | `f32` | m/s | $[-2000.0, 2000.0]$ | Populates canonical Up velocity $V_z$ in tracked state; zero-crossing marks apogee. |
| 18 | `position_x` | `f32` | m | $[-100\text{k}, 100\text{k}]$ | Directly populates canonical East position $P_x$ for View B track. |
| 19 | `position_y` | `f32` | m | $[-100\text{k}, 100\text{k}]$ | Directly populates canonical North position $P_y$ for View B track. |
| 20 | `position_z` | `f32` | m | $[-500.0, 50,000.0]$ | Directly populates canonical vertical position $P_z$ above pad origin for View B track. |
| 21 | `gyro_x` | `f32` | deg/s | $[-2000.0, 2000.0]$ | Body angular roll rate. Passed through for health monitoring. |
| 22 | `gyro_y` | `f32` | deg/s | $[-2000.0, 2000.0]$ | Body angular pitch rate. Passed through for health monitoring. |
| 23 | `gyro_z` | `f32` | deg/s | $[-2000.0, 2000.0]$ | Body angular yaw rate. Passed through for health monitoring. |

---

## 4. Packet Anomaly & Continuity Handling

1. **Plausibility & NaN Defense**:
   - Any packet containing `NaN`, `±Inf`, out-of-range sensor values, or rate jumps $> 1500\text{ m/s}$ is flagged (`is_plausible = false`) with specific reason bits (`FLAG_*`).
   - Flagged packets are **never dropped** (preserving observational auditability), but are marked with `flags |= FLAG_UNRELIABLE`.
   - **Extrapolation Invariant**: The renderer must **never extrapolate from a flagged packet**.
2. **Duplicate Packets ($timestamp == last\_timestamp$)**:
   - Flagged with `FLAG_TIME_DUPLICATE`.
   - The tracker records the duplicate in metrics, preserves the existing state, and does not advance time or emit a redundant state transition.
3. **Out-of-Order Packets ($timestamp < last\_timestamp$)**:
   - Flagged with `FLAG_TIME_BACKWARDS`.
   - During live flight tracking, time is strictly monotonic forward. Out-of-order samples are ignored for forward track progression (logged with warning) to prevent rendering jitter.
4. **Dropped Packets & Gaps ($dt > 400\text{ ms}$)**:
   - Flagged with `FLAG_PACKET_GAP` with recorded missed packet count $\approx (dt / 200\text{ ms}) - 1$.
   - **Extrapolation Policy**: The renderer extrapolates linearly using the last known plausible velocity:
     $$\mathbf{P}(t) = \mathbf{P}_0 + \mathbf{V}_0 \cdot (t - t_0)$$
     up to a hard timeout of $1.0\text{ s}$ (5 missed frames). If the gap exceeds $1.0\text{ s}$, extrapolation halts and holds the last known position until the next valid packet arrives.

---

## 5. Flight Phase Derivation (Decoupled Bitmask & Kinematics)

> **Design Note**: The firmware bitmask encoding is subject to change. The tracker isolates phase decoding behind a modular interface (`FlightPhase::from_telemetry(bitmask, ...)`), allowing bit assignments to be remapped without touching the tracking engine, with kinematic fallback based on vehicle state ($accel_z, vel_z, position_z$).

Current reference mapping in flight test logs:
```
  Bitmask 3  (0b00000011)       -> PAD (Stationary, accumulating pad GPS running mean)
  Bitmask 7  (0b00000111)       -> BOOST (Motor firing, accel_z > 0)
                                -> COAST (Burnout detected, accel_z <= 0, vel_z > 0)
  Bitmask 15 (0b00001111)       -> DROGUE_DESCENT (Apogee passed, vel_z < 0, drogue deployed)
  Bitmask 31 (0b00011111)       -> MAIN_DESCENT (Main deployed, low descent rate)
  Bitmask 63 (0b00111111)       -> LANDED (Touchdown, vel_z == 0, position_z stationary)
```

Kinematic cross-check / fallback:
- **Pad**: $position_z \approx 0\text{ m}$, $vel_z \approx 0\text{ m/s}$.
- **Boost**: $accel_z > 15\text{ m/s}^2$, $vel_z > 5\text{ m/s}$.
- **Coast**: Burnout occurred, $accel_z \le 0\text{ m/s}^2$, $vel_z > 0\text{ m/s}$ climbing towards apogee.
- **Descent (Drogue/Main)**: $vel_z < -2\text{ m/s}$ falling from peak altitude.
- **Landed**: Altitude stable near ground, $vel \approx 0\text{ m/s}$ for $> 2\text{ s}$.

**Boundary Extrapolation Inhibits**:
- At **Burnout** (Boost $\to$ Coast), motor thrust drops to zero instantaneously.
- At **Apogee / Drogue Deployment** (Coast $\to$ Drogue) and **Main Deployment** (Drogue $\to$ Main), drag and deceleration change discontinuously.
- **Rule**: Linear velocity extrapolation is permitted within steady phases, but acceleration extrapolation across phase boundaries is strictly prohibited.

---

## 6. Output Contract & Diagnostic Verification Script

### 6.1 Rust Tracked State Structure
```rust
pub struct TrackedState {
    pub time_s: f64,
    pub position: [f32; 3],       // [pos_x, pos_y, pos_z] (Local ENU metres)
    pub velocity: [f32; 3],       // [vel_x, vel_y, vel_z] (Local ENU m/s)
    pub phase: FlightPhase,       // Pad, Boost, Coast, Drogue, Main, Landed
    pub is_plausible: bool,
    pub plausibility_flags: u32,
    pub gps_distance_m: f32,      // Distance from GPS-derived local position
    pub baro_alt_diff_m: f32,     // Distance from baro-derived height above pad
}
```

### 6.2 Diagnostic Evaluation Script
A standalone script (`scripts/run_direct_tracker_report.rs` or TS CLI) will process saved mission flights (`flight_clean.csv`, `flight_post_landing_oracle.jsonl`) and generate a report displaying:
1. **Track Accuracy**: Identity match between input telemetry `position/vel` and `TrackedState`.
2. **GPS vs Onboard Residuals**: Mean, standard deviation, and maximum displacement $\delta_{\text{gps}}$.
3. **Barometer vs Onboard Altitude Residuals**: Discrepancy between barometric pressure altitude and `position_z`.
4. **Trajectory Jumpiness**: Second difference metric $\Delta^2 P / \Delta t^2$ across frames.
5. **Phase Boundary Behavior**: Audit of behavior at Liftoff, Burnout, Apogee, and Parachute Deployments.
