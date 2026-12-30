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

export interface DatabaseSession {
    session_id: string;
    name: string;
    created_at: string;
    schema_hash: string;
    raw_log_path: string;
    status: string;
    packet_count: number;
    start_time_s: number | null;
    end_time_s: number | null;
    start_onboard_ts: number | null;
    end_onboard_ts: number | null;
}

export interface DownsampledRange {
    session_id: string;
    start_s: number;
    end_s: number;
    point_count: number;
    is_downsampled: boolean;
    columns: number[][]; // [time, alt, vel, accel_z, press, temp, lat, lon]
    column_names: string[];
}

export interface DatabaseSourceConfig {
    baseUrl?: string;
    wsBaseUrl?: string;
    maxPoints?: number;
}

export class DatabaseSource implements TelemetrySource {
    readonly id = 'database_source';
    readonly sourceType = 'database' as const;

    private _status: TelemetryStatus = {
        sourceType: 'database',
        state: 'DISCONNECTED',
        packetsReceived: 0,
        fps: 0,
        missedPackets: 0,
        gapDetected: false,
    };

    private baseUrl: string;
    private wsBaseUrl: string;
    private readonly maxPoints: number;
    private readonly maxTrajectoryPoints: number = 50000;

    // Active session metadata
    private currentSession: DatabaseSession | null = null;
    private ws: WebSocket | null = null;

    // Playback state
    public isPlaying = false;
    public currentTime = 0;
    public duration = 0;
    public startTime = 0;
    public playbackSpeed = 1.0;

    // Bounded plotData for live / scrub window [time, ch1, ch2, ...]
    private plotData: number[][] = Array.from({ length: CHANNEL_COUNT }, () => []);
    private trajectory: [number, number, number][] = [];
    private latestPacket: FlightDataPoint | null = null;

    // Overview downsampled data covering the whole session for scrubbing mini-map
    public overviewData: DownsampledRange | null = null;

    // Sequence gap tracking
    private lastSeq: number | null = null;
    private gapResetTimer: ReturnType<typeof setTimeout> | null = null;

    // Rate / FPS calculation
    private frameTimestamps: number[] = [];

    // FSM State Machine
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
    private playbackStateListeners = new Set<(playing: boolean, time: number) => void>();

    private rafScheduled = false;
    private lastStatusUpdate = 0;
    private lastPlaybackNotifyTime = 0;

    constructor(config: DatabaseSourceConfig = {}) {
        const host = typeof window !== 'undefined' ? (window.location.hostname || '127.0.0.1') : '127.0.0.1';
        const port = typeof window !== 'undefined' && window.location.port ? window.location.port : '3000';
        const wsProto = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const httpProto = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'https:' : 'http:';
        this.baseUrl = config.baseUrl || `${httpProto}//${host}:${port}`;
        this.wsBaseUrl = config.wsBaseUrl || `${wsProto}//${host}:${port}`;
        this.maxPoints = config.maxPoints || 2000;
    }

    get status(): TelemetryStatus {
        return { ...this._status };
    }

    get session(): DatabaseSession | null {
        return this.currentSession;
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

    onPlaybackState(cb: (playing: boolean, time: number) => void): () => void {
        this.playbackStateListeners.add(cb);
        cb(this.isPlaying, this.currentTime);
        return () => this.playbackStateListeners.delete(cb);
    }

    private notifyPlaybackState(force = false) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (!force && now - this.lastPlaybackNotifyTime < 250) {
            return;
        }
        this.lastPlaybackNotifyTime = now;
        for (const cb of this.playbackStateListeners) {
            cb(this.isPlaying, this.currentTime);
        }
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

    // --- API & Database Operations ---

    async listSessions(): Promise<DatabaseSession[]> {
        const res = await fetch(`${this.baseUrl}/api/sessions`);
        if (!res.ok) throw new Error(`Failed to list sessions: ${res.statusText}`);
        return await res.json();
    }

    async getSession(sessionId: string): Promise<DatabaseSession> {
        const res = await fetch(`${this.baseUrl}/api/sessions/${sessionId}`);
        if (!res.ok) throw new Error(`Failed to get session: ${res.statusText}`);
        return await res.json();
    }

    async importCSV(csvText: string, name?: string): Promise<{ session_id: string; packet_count: number }> {
        const payload = {
            name: name || `CSV Import ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`,
            csv: csvText,
        };
        const res = await fetch(`${this.baseUrl}/api/sessions/import_csv`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (!res.ok) {
            const errText = await res.text();
            throw new Error(`CSV Import failed (${res.status}): ${errText}`);
        }
        const data = await res.json();
        return data;
    }

    async queryRange(sessionId: string, startS: number, endS: number, resolution = 1000): Promise<DownsampledRange> {
        const url = `${this.baseUrl}/api/sessions/${sessionId}/range?start_s=${startS}&end_s=${endS}&resolution=${resolution}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`Failed to query range: ${res.statusText}`);
        return await res.json();
    }

    async loadSession(sessionId: string): Promise<boolean> {
        try {
            this.updateStatus({ state: 'CONNECTING', details: `Loading session ${sessionId}...` });
            const session = await this.getSession(sessionId);
            this.currentSession = session;

            this.startTime = session.start_time_s ?? 0;
            this.duration = session.end_time_s ?? 0;
            this.currentTime = this.startTime;

            // Fetch overview downsampled summary for full flight scrubbing
            try {
                const overview = await this.queryRange(sessionId, this.startTime, Math.max(this.duration, this.startTime + 0.1), 1000);
                this.overviewData = overview;
            } catch (e) {
                console.warn('Failed to load downsampled overview:', e);
            }

            // Connect to playback WebSocket
            await this.connectPlayback(sessionId);

            // Populate initial window with first batch
            await this.seedInitialWindow(sessionId, this.startTime);

            this.updateStatus({
                state: 'CONNECTED',
                details: `Session ${session.name} ready (${session.packet_count} packets)`
            });
            this.notifyPlaybackState(true);
            return true;
        } catch (err: any) {
            this.updateStatus({ state: 'ERROR', error: err.message });
            return false;
        }
    }

    private async seedInitialWindow(sessionId: string, targetTime: number) {
        try {
            const windowSpan = 30.0; // 30 second initial view
            const range = await this.queryRange(sessionId, Math.max(this.startTime, targetTime - windowSpan), targetTime + 1.0, 500);
            if (range.columns.length > 0 && range.columns[0].length > 0) {
                this.resetPlotBuffers();
                const times = range.columns[0];
                const alts = range.columns[1];
                const vels = range.columns[2];
                const accs = range.columns[3];
                const press = range.columns[4];
                const temps = range.columns[5];
                const lats = range.columns[6];
                const lons = range.columns[7];

                for (let i = 0; i < times.length; i++) {
                    const t = times[i];
                    const alt = alts[i];
                    const vel = vels[i];
                    const acc = accs[i];
                    const lat = lats[i];
                    const lon = lons[i];

                    const p = this.plotData;
                    p[0].push(t);
                    p[1].push(alt);
                    p[2].push(vel);
                    p[3].push(acc);
                    p[4].push(0); // airbrake
                    p[5].push(0); // mach
                    p[6].push(0); // airspeed
                    p[7].push(0); // tilt
                    p[8].push(0); // gyro_x
                    p[9].push(0); // gyro_y
                    p[10].push(0); // gyro_z
                    p[11].push(0); // mag_x
                    p[12].push(0); // mag_y
                    p[13].push(0); // mag_z
                    p[14].push(press[i] ?? 0);
                    p[15].push(temps[i] ?? 0);
                    p[16].push(0); // diff_pressure
                    p[17].push(0); // drogue_cont
                    p[18].push(0); // main_cont
                    p[19].push(alt); // gps_alt
                    p[20].push(0); // sats
                    p[21].push(0); // fix
                    p[22].push(0); // accel_x
                    p[23].push(0); // accel_y
                    p[24].push(0); // pos_x
                    p[25].push(0); // pos_y
                    p[26].push(0); // pos_z
                    p[27].push(lat);
                    p[28].push(lon);
                    p[29].push(0); // imu_accel_x
                    p[30].push(0); // imu_accel_y
                    p[31].push(0); // imu_accel_z
                    p[32].push(alt); // computed_alt
                    p[33].push(0);
                    p[34].push(0);

                    if (lat !== 0 || lon !== 0) {
                        this.trajectory.push([lat, lon, alt]);
                    }
                }

                if (times.length > 0) {
                    const lastIdx = times.length - 1;
                    this.latestPacket = {
                        timestamp: times[lastIdx],
                        altitude: alts[lastIdx],
                        velocity: vels[lastIdx],
                        accel_z: accs[lastIdx],
                        lat: lats[lastIdx],
                        lon: lons[lastIdx],
                        state: 0,
                        pressure: press[lastIdx],
                        temp: temps[lastIdx],
                    };
                }

                for (const renderCb of this.renderListeners) renderCb();
            }
        } catch (e) {
            console.warn('Could not seed initial window:', e);
        }
    }

    private connectPlayback(sessionId: string): Promise<void> {
        return new Promise((resolve) => {
            if (this.ws) {
                try { this.ws.close(); } catch (_) {}
                this.ws = null;
            }

            const url = `${this.wsBaseUrl}/ws/playback/${sessionId}`;
            const ws = new WebSocket(url);
            this.ws = ws;

            ws.onopen = () => {
                resolve();
            };

            ws.onmessage = (event) => {
                this.handleWsMessage(event.data);
            };

            ws.onerror = (err) => {
                console.warn('Playback WS error:', err);
                resolve(); // resolve anyway to avoid hanging
            };

            ws.onclose = () => {
                if (this.ws === ws) {
                    this.ws = null;
                    this.isPlaying = false;
                    this.notifyPlaybackState(true);
                }
            };
        });
    }

    private handleWsMessage(raw: string) {
        try {
            const msg = JSON.parse(raw);
            if (msg.type === 'telemetry') {
                const seq = Number(msg.seq);
                const data = msg.payload ?? msg.data;
                if (!data) return;

                if (this.lastSeq !== null && seq > this.lastSeq + 1) {
                    const missed = seq - (this.lastSeq + 1);
                    this._status.missedPackets += missed;
                    this._status.gapDetected = true;
                    for (const gapCb of this.gapListeners) {
                        gapCb({
                            expectedSeq: this.lastSeq + 1,
                            receivedSeq: seq,
                            missedCount: missed,
                            timestamp: performance.now(),
                        });
                    }
                }
                this.lastSeq = seq;

                this.ingestTelemetry(data);
                this._status.packetsReceived++;

                const t0 = performance.now();
                this.frameTimestamps.push(t0);
                const cutoff = t0 - 1000;
                while (this.frameTimestamps.length > 0 && this.frameTimestamps[0] < cutoff) {
                    this.frameTimestamps.shift();
                }
                this._status.fps = this.frameTimestamps.length;

                this.scheduleRenderTick();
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
            } else if (msg.type === 'status') {
                if (msg.uptime_s !== undefined) {
                    // Playback finished or progress
                }
            }
        } catch (_) {}
    }

    private scheduleRenderTick() {
        if (!this.rafScheduled) {
            this.rafScheduled = true;
            const scheduleRaf = typeof requestAnimationFrame !== 'undefined'
                ? requestAnimationFrame
                : (cb: any) => setTimeout(cb, 0);

            scheduleRaf(() => {
                this.rafScheduled = false;
                for (const cb of this.renderListeners) cb();

                const now = performance.now();
                if (now - this.lastPlaybackNotifyTime > 250) {
                    this.notifyPlaybackState(false);
                }

                if (now - this.lastStatusUpdate > 500) {
                    this.lastStatusUpdate = now;
                    this.updateStatus({});
                }
            });
        }
    }

    private ingestTelemetry(data: any) {
        const t = Number(data.time_s ?? 0);
        this.currentTime = t;

        const alt = Number(data.computed_altitude ?? 0);
        const vel = Number(data.vel_z ?? 0);
        const acc = Number(data.accel_z ?? 0);
        const lat = Number(data.lat ?? 0);
        const lon = Number(data.lon ?? 0);
        const press = Number(data.pressure ?? 0);
        const temp = Number(data.temperature ?? 0);

        // Append to bounded column arrays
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
        p[11].push(0);
        p[12].push(0);
        p[13].push(0);
        p[14].push(press);
        p[15].push(temp);
        p[16].push(0);
        p[17].push(0);
        p[18].push(0);
        p[19].push(alt);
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
        p[32].push(alt);
        p[33].push(0);
        p[34].push(0);

        // Keep bounded to maxPoints using amortized batch pruning
        const pruneThreshold = Math.floor(this.maxPoints * 1.2);
        if (p[0].length > pruneThreshold) {
            const dropCount = p[0].length - this.maxPoints;
            for (let c = 0; c < CHANNEL_COUNT; c++) {
                if (p[c].length > dropCount) {
                    p[c] = p[c].slice(dropCount);
                }
            }
        }

        if ((lat !== 0 || lon !== 0) && this.trackedTrajectory.length === 0) {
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

        const point: FlightDataPoint = {
            timestamp: t,
            altitude: alt,
            velocity: vel,
            accel_z: acc,
            lat,
            lon,
            state: this.fsmState,
            pressure: press,
            temp,
            ax: Number(data.accel_x ?? 0),
            ay: Number(data.accel_y ?? 0),
            az: acc,
            gx: Number(data.gyro_x ?? 0),
            gy: Number(data.gyro_y ?? 0),
            gz: Number(data.gyro_z ?? 0),
            gps_alt: alt,
            sats: Number(data.gps_fix ?? 0),
            fix: Number(data.gps_fix ?? 0),
        };
        this.latestPacket = point;

        for (const cb of this.packetListeners) cb(point);
    }

    // --- TelemetrySource standard controls ---

    async connect(sessionId?: string): Promise<void> {
        if (sessionId) {
            await this.loadSession(sessionId);
        } else {
            // Pick most recent session from list
            const sessions = await this.listSessions();
            if (sessions.length > 0) {
                await this.loadSession(sessions[0].session_id);
            } else {
                this.updateStatus({ state: 'CONNECTED', details: 'No active session in database' });
            }
        }
    }

    disconnect(): void {
        this.pause();
        if (this.ws) {
            try { this.ws.close(); } catch (_) {}
            this.ws = null;
        }
        this.updateStatus({ state: 'DISCONNECTED' });
    }

    reset(): void {
        this.pause();
        this.resetPlotBuffers();
        this.currentTime = this.startTime;
        this.notifyPlaybackState();
        for (const cb of this.renderListeners) cb();
    }

    private resetPlotBuffers() {
        this.plotData = Array.from({ length: CHANNEL_COUNT }, () => []);
        this.trajectory = [];
        this.latestTracked = null;
        this.trackedTrajectory = [];
        this.latestPacket = null;
        this.lastSeq = null;
    }

    downloadLog(activeParamTypes?: string[]): void {
        if (!this.currentSession) return;
        const exportUrl = `${this.baseUrl}/api/sessions/${this.currentSession.session_id}/export.csv`;
        if (typeof window !== 'undefined') {
            window.open(exportUrl, '_blank');
        }
    }

    // --- Historical Playback Controls ---

    play(rate?: number): void {
        if (rate !== undefined) this.playbackSpeed = rate;
        this.isPlaying = true;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'play', rate: this.playbackSpeed }));
        }
        this.notifyPlaybackState(true);
    }

    pause(): void {
        this.isPlaying = false;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'pause' }));
        }
        this.notifyPlaybackState(true);
    }

    togglePlay(): void {
        if (this.isPlaying) this.pause();
        else this.play();
    }

    async seek(timeS: number): Promise<void> {
        const clamped = Math.max(this.startTime, Math.min(this.duration, timeS));
        this.currentTime = clamped;

        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'seek', time_s: clamped }));
        }

        // Refill window around seek head
        if (this.currentSession) {
            await this.seedInitialWindow(this.currentSession.session_id, clamped);
        }

        this.notifyPlaybackState(true);
    }

    setPlaybackSpeed(speed: number): void {
        this.playbackSpeed = Math.max(0.25, Math.min(8.0, speed));
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'set_rate', rate: this.playbackSpeed }));
        }
        this.notifyPlaybackState(true);
    }
}
