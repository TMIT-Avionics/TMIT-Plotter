// --- CSV PARSING (Standard) ---
export type RawCSV = {
    headers: string[];
    columns: number[][];
};

export function parseGenericCSV(csvText: string): RawCSV {
    const lines = csvText.trim().split(/\r?\n/);
    if (lines.length < 2) return { headers: [], columns: [] };

    const headers = lines[0].split(',').map(h => h.trim());
    // Remove trailing empty headers (common in CSVs with trailing commas)
    while (headers.length > 0 && headers[headers.length - 1] === "") {
        headers.pop();
    }
    
    const numCols = headers.length;
    const columns: number[][] = Array.from({ length: numCols }, () => []);

    for (let i = 1; i < lines.length; i++) {
        const cells = lines[i].split(',').map(c => c.trim());
        
        // Skip truly empty lines
        if (cells.length === 1 && cells[0] === "") continue;

        cells.forEach((cell, colIdx) => {
            if (colIdx < numCols) {
                const val = parseFloat(cell);
                columns[colIdx].push(isNaN(val) ? 0 : val);
            }
        });
        
        // If the row was shorter than headers, pad with 0s
        for (let colIdx = cells.length; colIdx < numCols; colIdx++) {
            columns[colIdx].push(0);
        }
    }

    return { headers, columns };
}

// PACKET SIZE = 101 Bytes
// 4 (Time) + 1 (State) + 12 (Est) + 4 (Airbrake) + 12 (Physics) + 36 (IMU) + 12 (Env) + 2 (Cont) + 18 (GPS)
export const PACKET_SIZE = 101;

export interface RocketPacket {
    timestamp: number;
    state: number;
    // Estimator
    altitude: number;
    velocity: number;
    accel_z: number;
    // Control
    airbrake_extension: number;
    // Physics
    mach_number: number;
    airspeed_tas: number;
    tilt_angle: number;
    // IMU
    ax: number; ay: number; az: number;
    gx: number; gy: number; gz: number;
    mx: number; my: number; mz: number;
    // Environment
    pressure: number;
    temp: number;
    diff_pressure: number;
    // Continuity
    drogue_continuity: number;
    main_continuity: number;
    // GPS
    lat: number;
    lon: number;
    gps_alt: number;
    gps_iTOW: number;
    sats: number;
    fix: number;
}

export function parseRocketPacket(buffer: ArrayBuffer): RocketPacket | null {
    if (buffer.byteLength < PACKET_SIZE) return null;
    const view = new DataView(buffer);
    let offset = 0;

    const packet: any = {};

    // 1. Header (Timestamp & State)
    packet.timestamp = view.getUint32(offset, true); offset += 4;
    packet.state = view.getUint8(offset); offset += 1;

    // 2. Estimator State
    packet.altitude = view.getFloat32(offset, true); offset += 4;
    packet.velocity = view.getFloat32(offset, true); offset += 4;
    packet.accel_z = view.getFloat32(offset, true); offset += 4;

    // 3. Control System
    packet.airbrake_extension = view.getFloat32(offset, true); offset += 4;

    // 4. Physics Data
    packet.mach_number = view.getFloat32(offset, true); offset += 4;
    packet.airspeed_tas = view.getFloat32(offset, true); offset += 4;
    packet.tilt_angle = view.getFloat32(offset, true); offset += 4;

    // 5. Raw Sensors (IMU)
    packet.ax = view.getFloat32(offset, true); offset += 4;
    packet.ay = view.getFloat32(offset, true); offset += 4;
    packet.az = view.getFloat32(offset, true); offset += 4;

    packet.gx = view.getFloat32(offset, true); offset += 4;
    packet.gy = view.getFloat32(offset, true); offset += 4;
    packet.gz = view.getFloat32(offset, true); offset += 4;

    packet.mx = view.getFloat32(offset, true); offset += 4;
    packet.my = view.getFloat32(offset, true); offset += 4;
    packet.mz = view.getFloat32(offset, true); offset += 4;

    // 6. Environment
    packet.pressure = view.getFloat32(offset, true); offset += 4;
    packet.temp = view.getFloat32(offset, true); offset += 4;
    packet.diff_pressure = view.getFloat32(offset, true); offset += 4;

    // 7. Continuity (NEW)
    packet.drogue_continuity = view.getUint8(offset); offset += 1;
    packet.main_continuity = view.getUint8(offset); offset += 1;

    // 8. GPS
    packet.lat = view.getInt32(offset, true) / 1e7; offset += 4; // Int32 scaled
    packet.lon = view.getInt32(offset, true) / 1e7; offset += 4; // Int32 scaled
    packet.gps_alt = view.getFloat32(offset, true); offset += 4;
    packet.gps_iTOW = view.getUint32(offset, true); offset += 4;
    packet.sats = view.getUint8(offset); offset += 1;
    packet.fix = view.getUint8(offset); offset += 1;

    return packet as RocketPacket;
}

// PACKET SIZE = 86 Bytes
// 4 (Time) + 1 (Bitmask) + 8 (Env) + 12 (IMU Accel) + 12 (Accel) + 4 (Alt) + 9 (GPS) + 12 (Vel) + 12 (Pos) + 12 (Gyro)
export const SFT_PACKET_SIZE = 86;

export interface StandardFlightTelemetry {
    timestamp: number;    // Monotonic elapsed time in ms
    time_s: number;       // Elapsed time in seconds for plotting (timestamp / 1000.0)
    bitmask: number;
    pressure: number;
    temperature: number;
    imu_accel_x: number; imu_accel_y: number; imu_accel_z: number;
    accel_x: number; accel_y: number; accel_z: number;
    computed_altitude: number;
    gps_lat: number;      // Raw scaled integer (deg * 1e7)
    gps_lon: number;      // Raw scaled integer (deg * 1e7)
    lat: number;          // WGS84 decimal degrees (gps_lat / 1e7) for map rendering
    lon: number;          // WGS84 decimal degrees (gps_lon / 1e7) for map rendering
    gps_fix: number;
    vel_x: number; vel_y: number; vel_z: number;
    position_x: number; position_y: number; position_z: number;
    gyro_x: number; gyro_y: number; gyro_z: number;
}

function sanitizeFloat(val: number): number {
    return Number.isFinite(val) ? val : 0.0;
}

export function parseStandardFlightTelemetry(buffer: ArrayBuffer): StandardFlightTelemetry | null {
    if (buffer.byteLength < SFT_PACKET_SIZE) return null;
    const view = new DataView(buffer);
    let offset = 0;

    const timestamp = view.getUint32(offset, true); offset += 4;
    const bitmask = view.getUint8(offset); offset += 1;
    const pressure = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const temperature = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;

    const imu_accel_x = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const imu_accel_y = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const imu_accel_z = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;

    const accel_x = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const accel_y = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const accel_z = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;

    const computed_altitude = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;

    const gps_lat = view.getInt32(offset, true); offset += 4;
    const gps_lon = view.getInt32(offset, true); offset += 4;
    const gps_fix = view.getUint8(offset); offset += 1;

    const vel_x = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const vel_y = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const vel_z = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;

    const position_x = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const position_y = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const position_z = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;

    const gyro_x = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const gyro_y = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;
    const gyro_z = sanitizeFloat(view.getFloat32(offset, true)); offset += 4;

    return {
        timestamp,
        time_s: timestamp / 1000.0,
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
        lat: gps_lat / 1e7,
        lon: gps_lon / 1e7,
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
    };
}