import uPlot from 'uplot';
import { FlightDataPoint } from '../hooks/useFlightData';
import { 
    TelemetrySource, 
    TelemetryStatus, 
    ConnectionState, 
    GapEvent, 
    ChannelName, 
    CHANNEL_INDICES, 
    CHANNEL_COUNT,
    TrackedState 
} from './TelemetrySource';
import { latencyMetrics } from '../utils/latencyProbe';

export interface DaemonConfig {
    wsUrl?: string;
    maxPoints?: number;
    initialBackoffMs?: number;
    maxBackoffMs?: number;
}

export class DaemonSource implements TelemetrySource {
    readonly id = 'daemon_source';
    readonly sourceType = 'daemon' as const;

    private _status: TelemetryStatus = {
        sourceType: 'daemon',
        state: 'DISCONNECTED',
        packetsReceived: 0,
        fps: 0,
        missedPackets: 0,
        gapDetected: false,
    };

    private ws: WebSocket | null = null;
    private isManualDisconnect = false;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private currentBackoffMs: number;
    private readonly wsUrl: string;
    private readonly maxPoints: number;
    private readonly maxTrajectoryPoints: number = 50000;
    private readonly initialBackoffMs: number;
    private readonly maxBackoffMs: number;

    // Zero-alloc bounded column arrays for uPlot: [time[], ch1[], ch2[], ...]
    private plotData: number[][] = Array.from({ length: CHANNEL_COUNT }, () => []);
    private fullFlightData: number[][] = Array.from({ length: CHANNEL_COUNT }, () => []);
    private trajectory: [number, number, number][] = [];
    private latestPacket: FlightDataPoint | null = null;

    // Sequence gap detection
    private lastSeq: number | null = null;
    private gapResetTimer: ReturnType<typeof setTimeout> | null = null;

    // Rate / FPS calculation
    private frameTimestamps: number[] = [];

    // FSM State Machine (matching useFlightData)
    private fsmState: number = 0;
    private fsmAltRefs: number[] = [];
    private fsmPressureRefs: number[] = [];
    private fsmBoostTime: number | null = null;
    private fsmMinPressure: number | null = null;
    private fsmBaselineAlt: number | null = null;

    // Tracked state buffer (Stage 4B)
    private latestTracked: TrackedState | null = null;
    private trackedTrajectory: TrackedState[] = [];
    private trackedStateListeners = new Set<(state: TrackedState) => void>();

    // Event listeners
    private statusListeners = new Set<(status: TelemetryStatus) => void>();
    private gapListeners = new Set<(gap: GapEvent) => void>();
    private packetListeners = new Set<(packet: FlightDataPoint) => void>();
    private renderListeners = new Set<() => void>();

    // Latency & rAF batching
    private rafScheduled = false;
    private latestParseT0: number = 0;
    private lastStatusUpdate: number = 0;

    constructor(config: DaemonConfig = {}) {
        const host = typeof window !== 'undefined' ? (window.location.hostname || '127.0.0.1') : '127.0.0.1';
        const port = typeof window !== 'undefined' && window.location.port ? window.location.port : '3000';
        const proto = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        this.wsUrl = config.wsUrl || `${proto}//${host}:${port}/ws/live`;
        this.maxPoints = config.maxPoints || 2000;
        this.initialBackoffMs = config.initialBackoffMs || 100;
        this.maxBackoffMs = config.maxBackoffMs || 5000;
        this.currentBackoffMs = this.initialBackoffMs;
    }

    get status(): TelemetryStatus {
        return { ...this._status };
    }

    private updateStatus(patch: Partial<TelemetryStatus>) {
        this._status = { ...this._status, ...patch };
        for (const listener of this.statusListeners) {
            listener(this._status);
        }
    }

    onStatusChange(cb: (status: TelemetryStatus) => void): () => void {
        this.statusListeners.add(cb);
        cb(this.status);
        return () => this.statusListeners.delete(cb);
    }

    onGap(cb: (gap: GapEvent) => void): () => void {
        this.gapListeners.add(cb);
        return () => this.gapListeners.delete(cb);
    }

    subscribe(cb: (packet: FlightDataPoint) => void): () => void {
        return this.onPacket(cb);
    }

    onPacket(cb: (packet: FlightDataPoint) => void): () => void {
        this.packetListeners.add(cb);
        return () => this.packetListeners.delete(cb);
    }

    onRender(cb: () => void): () => void {
        this.renderListeners.add(cb);
        return () => this.renderListeners.delete(cb);
    }

    latest(): FlightDataPoint | null {
        return this.latestPacket;
    }

    getLatest(): FlightDataPoint | null {
        return this.latestPacket;
    }

    window(channel: number | ChannelName, n?: number): number[] {
        const idx = typeof channel === 'number' ? channel : CHANNEL_INDICES[channel];
        const col = this.plotData[idx] || [];
        if (n === undefined || n >= col.length) {
            return col.slice();
        }
        return col.slice(col.length - n);
    }

    getAlignedData(): uPlot.AlignedData {
        return this.plotData as unknown as uPlot.AlignedData;
    }

    getChannelData(channel: number | ChannelName): number[] {
        const idx = typeof channel === 'number' ? channel : CHANNEL_INDICES[channel];
        return this.plotData[idx] || [];
    }

    onTrackedState(cb: (state: TrackedState) => void): () => void {
        this.trackedStateListeners.add(cb);
        return () => this.trackedStateListeners.delete(cb);
    }

    latestTrackedState(): TrackedState | null {
        return this.latestTracked;
    }

    getTrackedTrajectory(): TrackedState[] {
        return this.trackedTrajectory;
    }

    getTrajectory(): [number, number, number][] {
        return this.trajectory;
    }

    async connect(): Promise<void> {
        this.isManualDisconnect = false;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }

        if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
            return;
        }

        this.updateStatus({ state: 'CONNECTING', error: undefined });

        try {
            const socket = new WebSocket(this.wsUrl);
            this.ws = socket;

            socket.onopen = () => {
                this.currentBackoffMs = this.initialBackoffMs;
                this.updateStatus({
                    state: 'CONNECTED',
                    error: undefined,
                    details: `Connected to ${this.wsUrl}`
                });
            };

            socket.onmessage = (event: MessageEvent) => {
                this.handleMessage(event.data);
            };

            socket.onerror = (err) => {
                this.updateStatus({
                    error: 'WebSocket transport error'
                });
            };

            socket.onclose = () => {
                this.ws = null;
                if (!this.isManualDisconnect) {
                    this.updateStatus({
                        state: 'RECONNECTING',
                        details: `Reconnecting in ${this.currentBackoffMs}ms...`
                    });
                    this.scheduleReconnect();
                } else {
                    this.updateStatus({ state: 'DISCONNECTED' });
                }
            };
        } catch (err: any) {
            this.updateStatus({
                state: 'ERROR',
                error: err?.message || 'Failed to initialize WebSocket'
            });
            this.scheduleReconnect();
        }
    }

    private scheduleReconnect() {
        if (this.isManualDisconnect || this.reconnectTimer) return;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.currentBackoffMs = Math.min(this.currentBackoffMs * 2, this.maxBackoffMs);
            this.connect();
        }, this.currentBackoffMs);
    }

    disconnect(): void {
        this.isManualDisconnect = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.gapResetTimer) {
            clearTimeout(this.gapResetTimer);
            this.gapResetTimer = null;
        }
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        this.updateStatus({ state: 'DISCONNECTED', details: 'Disconnected by user' });
    }

    reset(): void {
        this.plotData = Array.from({ length: CHANNEL_COUNT }, () => []);
        this.fullFlightData = Array.from({ length: CHANNEL_COUNT }, () => []);
        this.trajectory = [];
        this.latestTracked = null;
        this.trackedTrajectory = [];
        this.latestPacket = null;
        this.lastSeq = null;
        this.frameTimestamps = [];
        
        this.fsmState = 0;
        this.fsmAltRefs = [];
        this.fsmPressureRefs = [];
        this.fsmBoostTime = null;
        this.fsmMinPressure = null;
        this.fsmBaselineAlt = null;

        this.updateStatus({
            packetsReceived: 0,
            fps: 0,
            missedPackets: 0,
            gapDetected: false,
            latencyMs: undefined,
            lastPacketTime: undefined,
        });

        // Notify renderers of reset
        for (const renderCb of this.renderListeners) {
            renderCb();
        }
    }

    private handleMessage(raw: string) {
        let msg: any;
        try {
            msg = JSON.parse(raw);
        } catch {
            return;
        }

        const t0 = performance.now();

        if (msg.type === 'telemetry') {
            const seq = Number(msg.seq);
            const data = msg.payload ?? msg.data;
            if (!data) return;

            // 1. Sequence gap check
            if (this.lastSeq !== null && seq > this.lastSeq + 1) {
                const missed = seq - (this.lastSeq + 1);
                const gapEvent: GapEvent = {
                    expectedSeq: this.lastSeq + 1,
                    receivedSeq: seq,
                    missedCount: missed,
                    timestamp: t0,
                };
                this._status.missedPackets += missed;
                this._status.gapDetected = true;
                
                for (const gapCb of this.gapListeners) {
                    gapCb(gapEvent);
                }

                if (this.gapResetTimer) clearTimeout(this.gapResetTimer);
                this.gapResetTimer = setTimeout(() => {
                    this.gapResetTimer = null;
                    this.updateStatus({ gapDetected: false });
                }, 2000);
            }
            this.lastSeq = seq;

            // 2. Ingest telemetry packet
            this.ingestTelemetry(data);

            // 3. FPS & packet count accounting
            this._status.packetsReceived++;
            this._status.lastPacketTime = t0;
            this.frameTimestamps.push(t0);
            const cutoff = t0 - 1000;
            while (this.frameTimestamps.length > 0 && this.frameTimestamps[0] < cutoff) {
                this.frameTimestamps.shift();
            }
            this._status.fps = this.frameTimestamps.length;

            // 4. Schedule rAF render tick with accurate latency measurement (budget: ingest + draw execution)
            const ingestDuration = performance.now() - t0;
            if (!this.rafScheduled) {
                this.rafScheduled = true;
                const scheduleRaf = typeof requestAnimationFrame !== 'undefined' 
                    ? requestAnimationFrame 
                    : (cb: any) => setTimeout(cb, 0);
                scheduleRaf(() => {
                    this.rafScheduled = false;
                    const drawStart = performance.now();
                    for (const renderCb of this.renderListeners) {
                        renderCb();
                    }
                    const drawEnd = performance.now();
                    const totalExecutionTime = ingestDuration + (drawEnd - drawStart);
                    latencyMetrics.recordDuration(totalExecutionTime);
                    this._status.latencyMs = totalExecutionTime;

                    // Throttle status updates to React state (max 2 Hz) to avoid hot-path re-renders
                    const now = performance.now();
                    if (now - this.lastStatusUpdate > 500) {
                        this.lastStatusUpdate = now;
                        this.updateStatus({});
                    }
                });
            }
        } else if (msg.type === 'tracked_state') {
            const state = (msg.payload ?? msg.data) as TrackedState;
            if (state) {
                this.latestTracked = state;
                const lat = state.gps_lat;
                const lon = state.gps_lon;
                const alt = state.position[2] ?? 0;
                const isValidCoord = Math.abs(lat) > 0.0001 && Math.abs(lon) > 0.0001
                    && !isNaN(lat) && !isNaN(lon)
                    && lat >= -90 && lat <= 90
                    && lon >= -180 && lon <= 180;

                if (isValidCoord) {
                    const lastTraj = this.trajectory[this.trajectory.length - 1];
                    let shouldAdd = false;
                    if (!lastTraj) {
                        shouldAdd = true;
                    } else {
                        const dLat = (lat - lastTraj[0]) * 111320;
                        const dLon = (lon - lastTraj[1]) * 111320 * Math.cos((lat * Math.PI) / 180);
                        const dAlt = Math.abs(alt - lastTraj[2]);
                        const distSq = dLat * dLat + dLon * dLon + dAlt * dAlt;
                        const lastTrackedPt = this.trackedTrajectory[this.trackedTrajectory.length - 1];
                        const timeSinceLast = lastTrackedPt ? (state.time_s - lastTrackedPt.time_s) : 999;
                        const phaseChanged = lastTrackedPt ? (lastTrackedPt.phase !== state.phase) : false;

                        if (distSq >= 0.25 || timeSinceLast >= 2.0 || phaseChanged) {
                            shouldAdd = true;
                        }
                    }

                    if (shouldAdd) {
                        this.trackedTrajectory.push(state);
                        this.trajectory.push([lat, lon, alt]);

                        if (this.trackedTrajectory.length > this.maxTrajectoryPoints) {
                            this.trackedTrajectory = this.trackedTrajectory.filter((_, idx) => idx === 0 || idx % 2 === 0 || idx === this.trackedTrajectory.length - 1);
                        }
                        if (this.trajectory.length > this.maxTrajectoryPoints) {
                            this.trajectory = this.trajectory.filter((_, idx) => idx === 0 || idx % 2 === 0 || idx === this.trajectory.length - 1);
                        }
                    }
                }

                for (const cb of this.trackedStateListeners) {
                    cb(state);
                }
            }
        } else if (msg.type === 'gap') {
            const missed = Number(msg.missed_count ?? msg.data?.missed ?? 1);
            this._status.missedPackets += missed;
            this._status.gapDetected = true;
            this.updateStatus({});
        } else if (msg.type === 'status') {
            const packets = msg.packets_received ?? msg.frames_ingested ?? 0;
            const clients = msg.active_clients ?? 0;
            const uptime = msg.uptime_s ?? 0;
            this.updateStatus({
                details: `Daemon: ${packets} packets, ${clients} client(s) active, uptime: ${uptime.toFixed(0)}s`
            });
        } else if (msg.type === 'error') {
            this.updateStatus({ error: msg.message });
        }
    }

    private ingestTelemetry(data: any) {
        const t = Number(data.time_s ?? (data.timestamp ? data.timestamp / 1000 : 0));

        // Time monotonicity & wrap-around guard
        const lastT = this.plotData[0].length > 0 ? this.plotData[0][this.plotData[0].length - 1] : -1;
        if (t < lastT - 4.0) {
            this.reset();
        } else if (t <= lastT && lastT !== -1) {
            return; // Ignore minor out-of-order packets
        }
        const alt = Number(data.computed_altitude ?? 0);
        const vel = Number(data.vel_z ?? 0);
        const acc = Number(data.accel_z ?? 0);
        const lat = Number(data.lat ?? (data.gps_lat ? data.gps_lat / 1e7 : 0));
        const lon = Number(data.lon ?? (data.gps_lon ? data.gps_lon / 1e7 : 0));
        const currentP = Number(data.pressure ?? 0);

        // FSM State Machine (matching legacy logic)
        const pressure_hpa = currentP > 2000 ? currentP / 100.0 : currentP;
        const rawBaroAlt = currentP > 0 ? 44330.0 * (1.0 - Math.pow(pressure_hpa / 1013.25, 0.1903)) : alt;

        if (this.fsmBaselineAlt === null && currentP > 0) {
            this.fsmBaselineAlt = rawBaroAlt;
        }
        const baroAlt = rawBaroAlt - (this.fsmBaselineAlt || 0);

        this.fsmAltRefs.push(baroAlt);
        if (this.fsmAltRefs.length > 2) this.fsmAltRefs.shift();

        this.fsmPressureRefs.push(pressure_hpa);
        if (this.fsmPressureRefs.length > 2) this.fsmPressureRefs.shift();

        let computedState = this.fsmState;
        switch (computedState) {
            case 0: // STANDBY -> BOOST
                if (this.fsmAltRefs.length === 2 && this.fsmAltRefs[0] > 15 && this.fsmAltRefs[1] > 15) {
                    computedState = 1;
                    this.fsmBoostTime = t;
                }
                break;
            case 1: // BOOST -> COAST
                if (this.fsmBoostTime !== null && (t - this.fsmBoostTime) >= 3.0) {
                    computedState = 2;
                }
                break;
            case 2: // COAST -> DROGUE
                if (this.fsmMinPressure === null) this.fsmMinPressure = pressure_hpa;
                if (pressure_hpa < this.fsmMinPressure) this.fsmMinPressure = pressure_hpa;
                // Calibrated apogee: pressure rise of >= 0.5 hPa (approx 4.1m drop from apex)
                if ((pressure_hpa - this.fsmMinPressure) > 0.5) {
                    computedState = 3;
                }
                break;
            case 3: // DROGUE -> MAIN
                if (this.fsmAltRefs.length === 2 && this.fsmAltRefs[0] < 450 && this.fsmAltRefs[1] < 450) {
                    computedState = 4;
                }
                break;
            case 4: // MAIN -> RECOVERY / LANDED
                if (this.fsmPressureRefs.length === 2) {
                    // Calibrated landed threshold: delta P < 0.05 hPa (5 Pa) between samples
                    if (Math.abs(this.fsmPressureRefs[1] - this.fsmPressureRefs[0]) < 0.05) {
                        computedState = 5;
                    }
                }
                break;
        }
        this.fsmState = computedState;

        // Construct FlightDataPoint
        const point: FlightDataPoint = {
            timestamp: t,
            altitude: alt,
            velocity: vel,
            accel_z: acc,
            lat,
            lon,
            state: computedState,
            pressure: currentP,
            temp: Number(data.temperature ?? 0),
            ax: Number(data.accel_x ?? 0),
            ay: Number(data.accel_y ?? 0),
            az: acc,
            gx: Number(data.gyro_x ?? 0),
            gy: Number(data.gyro_y ?? 0),
            gz: Number(data.gyro_z ?? 0),
            mx: 0,
            my: 0,
            mz: 0,
            gps_alt: alt,
            sats: Number(data.gps_fix ?? 0),
            fix: Number(data.gps_fix ?? 0),
            bitmask: data.bitmask ?? 0,
            imu_ax: Number(data.imu_accel_x ?? 0),
            imu_ay: Number(data.imu_accel_y ?? 0),
            imu_az: Number(data.imu_accel_z ?? 0),
        };
        this.latestPacket = point;

        // Push to bounded column arrays
        const p = this.plotData;
        p[0].push(t);
        p[1].push(alt);
        p[2].push(vel);
        p[3].push(acc);
        p[4].push(0); // airbrake
        p[5].push(0); // mach
        p[6].push(0); // airspeed
        p[7].push(0); // tilt
        p[8].push(Number(data.gyro_x ?? 0));
        p[9].push(Number(data.gyro_y ?? 0));
        p[10].push(Number(data.gyro_z ?? 0));
        p[11].push(0); // mag_x
        p[12].push(0); // mag_y
        p[13].push(0); // mag_z
        p[14].push(currentP);
        p[15].push(Number(data.temperature ?? 0));
        p[16].push(0); // diff_pressure
        p[17].push(0); // drogue_continuity
        p[18].push(0); // main_continuity
        p[19].push(alt); // gps_alt
        p[20].push(Number(data.gps_fix ?? 0));
        p[21].push(Number(data.gps_fix ?? 0));
        p[22].push(Number(data.accel_x ?? 0));
        p[23].push(Number(data.accel_y ?? 0));
        p[24].push(Number(data.position_x ?? 0));
        p[25].push(Number(data.position_y ?? 0));
        p[26].push(Number(data.position_z ?? 0));
        p[27].push(lat);
        p[28].push(lon);
        p[29].push(Number(data.imu_accel_x ?? 0));
        p[30].push(Number(data.imu_accel_y ?? 0));
        p[31].push(Number(data.imu_accel_z ?? 0));
        p[32].push(baroAlt);
        p[33].push(0);
        p[34].push(0);

        // Retain un-spliced full flight log for post-flight CSV export
        for (let i = 0; i < CHANNEL_COUNT; i++) {
            this.fullFlightData[i].push(p[i][p[i].length - 1]);
        }

        // Cap arrays to maxPoints
        if (p[0].length > this.maxPoints) {
            const excess = p[0].length - this.maxPoints;
            for (let i = 0; i < CHANNEL_COUNT; i++) {
                p[i].splice(0, excess);
            }
        }

        // Push trajectory (if trackedTrajectory is not actively populated)
        const isValidCoord = Math.abs(lat) > 0.0001 && Math.abs(lon) > 0.0001
            && !isNaN(lat) && !isNaN(lon)
            && lat >= -90 && lat <= 90
            && lon >= -180 && lon <= 180;
        if (isValidCoord && this.trackedTrajectory.length === 0) {
            const lastTraj = this.trajectory[this.trajectory.length - 1];
            let shouldAdd = false;
            if (!lastTraj) {
                shouldAdd = true;
            } else {
                const dLat = (lat - lastTraj[0]) * 111320;
                const dLon = (lon - lastTraj[1]) * 111320 * Math.cos((lat * Math.PI) / 180);
                const dAlt = Math.abs(alt - lastTraj[2]);
                const distSq = dLat * dLat + dLon * dLon + dAlt * dAlt;
                if (distSq >= 0.25) {
                    shouldAdd = true;
                }
            }
            if (shouldAdd) {
                this.trajectory.push([lat, lon, alt]);
                if (this.trajectory.length > this.maxTrajectoryPoints) {
                    this.trajectory = this.trajectory.filter((_, idx) => idx === 0 || idx % 2 === 0 || idx === this.trajectory.length - 1);
                }
            }
        }

        // Notify packet listeners
        for (const pktCb of this.packetListeners) {
            pktCb(point);
        }
    }

    downloadLog(activeParamTypes?: string[]): void {
        const dataSource = this.fullFlightData[0]?.length > 0 ? this.fullFlightData : this.plotData;
        if (dataSource[0].length === 0) {
            if (typeof alert !== 'undefined') alert('No data to download.');
            return;
        }

        const PARAM_COLUMN_MAP: Record<string, { index: number; header: string }> = {
            ALTITUDE:    { index: 1,  header: 'Altitude_m' },
            VELOCITY:    { index: 2,  header: 'Velocity_ms' },
            ACCEL_Z:     { index: 3,  header: 'AccelZ_G' },
            GYRO_X:      { index: 8,  header: 'GyroX_dps' },
            GYRO_Y:      { index: 9,  header: 'GyroY_dps' },
            GYRO_Z:      { index: 10, header: 'GyroZ_dps' },
            PRESSURE:    { index: 14, header: 'Pressure_Pa' },
            TEMPERATURE: { index: 15, header: 'Temp_C' },
            GPS_ALT:     { index: 19, header: 'GPS_Alt_m' },
            ACCEL_X:     { index: 22, header: 'AccelX_G' },
            ACCEL_Y:     { index: 23, header: 'AccelY_G' },
            POS_X:       { index: 24, header: 'PosX_m' },
            POS_Y:       { index: 25, header: 'PosY_m' },
            POS_Z:       { index: 26, header: 'PosZ_m' },
            GPS_LAT:     { index: 27, header: 'GPS_Lat' },
            GPS_LON:     { index: 28, header: 'GPS_Lon' },
            IMU_ACCEL_X: { index: 29, header: 'IMU_AccelX_G' },
            IMU_ACCEL_Y: { index: 30, header: 'IMU_AccelY_G' },
            IMU_ACCEL_Z: { index: 31, header: 'IMU_AccelZ_G' },
            COMPUTED_ALT:{ index: 32, header: 'Computed_Alt_m' },
        };

        let headers: string[];
        let columnIndices: number[];

        if (activeParamTypes && activeParamTypes.length > 0) {
            headers = ['Time_s'];
            columnIndices = [0];
            for (const paramType of activeParamTypes) {
                const mapping = PARAM_COLUMN_MAP[paramType];
                if (mapping) {
                    headers.push(mapping.header);
                    columnIndices.push(mapping.index);
                }
            }
        } else {
            headers = [
                'Time_s', 'Altitude_m', 'Velocity_ms', 'AccelZ_G',
                'GyroX_dps', 'GyroY_dps', 'GyroZ_dps',
                'Pressure_Pa', 'Temp_C', 'GPS_Alt_m',
                'AccelX_G', 'AccelY_G', 'GPS_Lat', 'GPS_Lon',
                'IMU_AccelX_G', 'IMU_AccelY_G', 'IMU_AccelZ_G',
                'Computed_Alt_m'
            ];
            columnIndices = [
                0, 1, 2, 3, 8, 9, 10, 14, 15, 19, 22, 23, 27, 28, 29, 30, 31, 32
            ];
        }

        const rows = dataSource[0].map((_, i) =>
            columnIndices.map(colIdx => dataSource[colIdx]?.[i] ?? 0).join(',')
        );

        const csvContent = headers.join(',') + '\n' + rows.join('\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', `flight_log_daemon_${new Date().toISOString()}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }
}
