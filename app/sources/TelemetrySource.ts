import uPlot from 'uplot';
import { FlightDataPoint } from '../hooks/useFlightData';

export type ConnectionState = 'DISCONNECTED' | 'CONNECTING' | 'CONNECTED' | 'RECONNECTING' | 'ERROR';
export type SourceType = 'daemon' | 'legacy_serial' | 'csv' | 'database';

export interface TelemetryStatus {
    sourceType: SourceType;
    state: ConnectionState;
    packetsReceived: number;
    fps: number;
    lastPacketTime?: number;
    missedPackets: number;
    gapDetected: boolean;
    latencyMs?: number;
    error?: string;
    details?: string;
}

export interface GapEvent {
    expectedSeq: number;
    receivedSeq: number;
    missedCount: number;
    timestamp: number;
}

export const CHANNEL_COUNT = 35;

export const CHANNEL_INDICES = {
    TIME: 0,
    ALTITUDE: 1,
    VELOCITY: 2,
    ACCEL_Z: 3,
    AIRBRAKE: 4,
    MACH: 5,
    AIRSPEED: 6,
    TILT: 7,
    GYRO_X: 8,
    GYRO_Y: 9,
    GYRO_Z: 10,
    MAG_X: 11,
    MAG_Y: 12,
    MAG_Z: 13,
    PRESSURE: 14,
    TEMP: 15,
    DIFF_PRESSURE: 16,
    DROGUE_CONT: 17,
    MAIN_CONT: 18,
    GPS_ALT: 19,
    SATS: 20,
    FIX: 21,
    ACCEL_X: 22,
    ACCEL_Y: 23,
    POS_X: 24,
    POS_Y: 25,
    POS_Z: 26,
    GPS_LAT: 27,
    GPS_LON: 28,
    IMU_ACCEL_X: 29,
    IMU_ACCEL_Y: 30,
    IMU_ACCEL_Z: 31,
    COMPUTED_ALT: 32,
} as const;

export type ChannelName = keyof typeof CHANNEL_INDICES;

export interface TrackedState {
    seq: number;
    time_s: number;
    position: [number, number, number]; // [pos_x, pos_y, pos_z] (Local ENU metres)
    velocity: [number, number, number]; // [vel_x, vel_y, vel_z] (Local ENU m/s)
    phase: string;
    is_plausible: boolean;
    plausibility_flags: number;
    can_extrapolate: boolean;
    gps_lat: number;
    gps_lon: number;
    gps_fix: number;
    gps_local_enu: [number, number, number] | null;
    gps_residual_2d_m: number | null;
    baro_alt_diff_m: number | null;
}

export interface TelemetrySource {
    readonly id: string;
    readonly sourceType: SourceType;
    readonly status: TelemetryStatus;

    // Subscriptions (lifecycle & gap events)
    subscribe(cb: (packet: FlightDataPoint) => void): () => void;
    onStatusChange(cb: (status: TelemetryStatus) => void): () => void;
    onGap(cb: (gap: GapEvent) => void): () => void;
    onPacket(cb: (packet: FlightDataPoint) => void): () => void;
    onRender(cb: () => void): () => void;
    onTrackedState?(cb: (state: TrackedState) => void): () => void;

    // Accessors for rAF chart drawing (zero-copy, no React state in hot path)
    latest(): FlightDataPoint | null;
    getLatest(): FlightDataPoint | null;
    latestTrackedState?(): TrackedState | null;
    getTrackedTrajectory?(): TrackedState[];
    window(channel: number | ChannelName, n?: number): number[];
    getAlignedData(): uPlot.AlignedData;
    getChannelData(channel: number | ChannelName): number[];
    getTrajectory(): [number, number, number][]; // [lat, lon, alt]

    // Controls
    connect(...args: any[]): Promise<void>;
    disconnect(): void;
    reset(): void;
    downloadLog(activeParamTypes?: string[]): void;
}
