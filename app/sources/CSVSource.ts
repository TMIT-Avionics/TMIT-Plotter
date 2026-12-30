import uPlot from 'uplot';
import { FlightDataPoint } from '../hooks/useFlightData';
import { parseGenericCSV } from '../utils/parsers';
import { 
    TelemetrySource, 
    TelemetryStatus, 
    GapEvent, 
    ChannelName, 
    CHANNEL_INDICES, 
    CHANNEL_COUNT 
} from './TelemetrySource';
import { latencyMetrics } from '../utils/latencyProbe';

export type CSVColumnConfig = {
    colIdx: number;
    type: string;
    multiplier: number;
    unit: string;
};

export type CSVPlotMode = 'REALTIME' | 'COMPLETE';

export class CSVSource implements TelemetrySource {
    readonly id = 'csv_source';
    readonly sourceType = 'csv' as const;

    private _status: TelemetryStatus = {
        sourceType: 'csv',
        state: 'DISCONNECTED',
        packetsReceived: 0,
        fps: 0,
        missedPackets: 0,
        gapDetected: false,
    };

    private masterData: number[][] = [];
    private plotData: number[][] = Array.from({ length: CHANNEL_COUNT }, () => []);
    private trajectory: [number, number, number][] = [];
    private latestPacket: FlightDataPoint | null = null;

    private isPlaying = false;
    private currentTime = 0;
    private duration = 0;
    private playbackSpeed = 1;
    private plotMode: CSVPlotMode = 'REALTIME';

    private rafId?: number;
    private lastUpdate = 0;
    private lastEndIdx = -1;

    private statusListeners = new Set<(status: TelemetryStatus) => void>();
    private gapListeners = new Set<(gap: GapEvent) => void>();
    private packetListeners = new Set<(packet: FlightDataPoint) => void>();
    private renderListeners = new Set<() => void>();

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

    getTrajectory(): [number, number, number][] {
        return this.trajectory;
    }

    async connect(): Promise<void> {
        this.updateStatus({ state: 'CONNECTED', details: 'CSV Replay ready' });
    }

    disconnect(): void {
        this.pause();
        this.updateStatus({ state: 'DISCONNECTED' });
    }

    reset(): void {
        this.pause();
        if (this.masterData.length > 0 && this.masterData[0].length > 0) {
            this.currentTime = this.masterData[0][0];
            this.updatePlotData(this.currentTime, 'REALTIME');
        } else {
            this.plotData = Array.from({ length: CHANNEL_COUNT }, () => []);
            this.trajectory = [];
            this.latestPacket = null;
        }
        this.updateStatus({
            packetsReceived: 0,
            fps: 0,
            missedPackets: 0,
            gapDetected: false,
        });
        for (const cb of this.renderListeners) cb();
    }

    loadCSV(csvText: string, configs: CSVColumnConfig[]): boolean {
        const { columns } = parseGenericCSV(csvText);
        if (columns.length === 0) return false;

        const activeConfigs = configs.filter(c => c.type !== 'IGNORE');
        const timeConfig = activeConfigs.find(c => c.type === 'TIMESTAMP');
        if (!timeConfig) {
            if (typeof alert !== 'undefined') alert('No Timestamp column configured!');
            return false;
        }

        const newMasterData: number[][] = [];
        const rawTime = columns[timeConfig.colIdx];
        const scaledTime = rawTime.map(t => {
            if (timeConfig.unit === "HHMMSS.SS (GPS)") {
                const hh = Math.floor(t / 10000);
                const mm = Math.floor((t % 10000) / 100);
                const ss = t % 100;
                return hh * 3600 + mm * 60 + ss;
            }
            const v = t * timeConfig.multiplier;
            return isNaN(v) ? 0 : v;
        });
        newMasterData.push(scaledTime);

        const dataConfigs = activeConfigs.filter(c => c.type !== 'TIMESTAMP');
        dataConfigs.forEach(c => {
            newMasterData.push(columns[c.colIdx].map(v => {
                const result = v * c.multiplier;
                return isNaN(result) ? 0 : result;
            }));
        });

        this.masterData = newMasterData;

        const startTime = scaledTime[0];
        const endTime = scaledTime[scaledTime.length - 1];
        if (startTime === undefined || endTime === undefined) return false;

        this.duration = endTime;
        this.currentTime = startTime;
        this.updateStatus({ state: 'CONNECTED', details: `Loaded ${scaledTime.length} CSV rows` });

        this.updatePlotData(startTime, 'REALTIME');
        return true;
    }

    private updatePlotData(time: number, mode: CSVPlotMode = this.plotMode) {
        if (this.masterData.length === 0) return;

        const t0 = performance.now();

        if (mode === 'COMPLETE') {
            this.plotData = this.masterData;
            this.buildLatestAndTrajectory(this.masterData[0].length - 1);
            this.notifyRender(t0);
            return;
        }

        const timeCol = this.masterData[0];
        let endIdx = 0;
        for (let i = 0; i < timeCol.length; i++) {
            if (timeCol[i] > time) break;
            endIdx = i;
        }

        if (endIdx === this.lastEndIdx) return;
        this.lastEndIdx = endIdx;

        this.plotData = this.masterData.map(col => col.slice(0, endIdx + 1));
        this.buildLatestAndTrajectory(endIdx);
        this.notifyRender(t0);
    }

    private buildLatestAndTrajectory(endIdx: number) {
        if (this.masterData.length === 0 || endIdx < 0) return;
        const t = this.masterData[0]?.[endIdx] ?? 0;
        const alt = this.masterData[1]?.[endIdx] ?? 0;
        const vel = this.masterData[2]?.[endIdx] ?? 0;
        const acc = this.masterData[3]?.[endIdx] ?? 0;
        const lat = this.masterData[27]?.[endIdx] ?? 0;
        const lon = this.masterData[28]?.[endIdx] ?? 0;

        const point: FlightDataPoint = {
            timestamp: t,
            altitude: alt,
            velocity: vel,
            accel_z: acc,
            lat,
            lon,
            state: 0,
        };
        this.latestPacket = point;

        for (const cb of this.packetListeners) {
            cb(point);
        }

        // Rebuild trajectory
        const traj: [number, number, number][] = [];
        const latCol = this.masterData[27];
        const lonCol = this.masterData[28];
        const altCol = this.masterData[1];
        if (latCol && lonCol) {
            for (let i = 0; i <= endIdx; i++) {
                const la = latCol[i];
                const lo = lonCol[i];
                const al = altCol ? altCol[i] : 0;
                if (Math.abs(la) > 0.1 && Math.abs(lo) > 0.1) {
                    traj.push([la, lo, al]);
                }
            }
        }
        this.trajectory = traj;
    }

    private notifyRender(t0: number) {
        for (const cb of this.renderListeners) {
            cb();
        }
        const t1 = performance.now();
        const duration = t1 - t0;
        latencyMetrics.recordDuration(duration);
        this._status.latencyMs = duration;
        this._status.packetsReceived = this.plotData[0]?.length || 0;
        this.updateStatus({});
    }

    play(): void {
        if (this.isPlaying) return;
        this.isPlaying = true;
        let lastRealTime = performance.now();

        const loop = (now: number) => {
            if (!this.isPlaying) return;
            const delta = (now - lastRealTime) / 1000;
            lastRealTime = now;

            this.currentTime += delta * this.playbackSpeed;
            if (now - this.lastUpdate > 50) {
                this.updatePlotData(this.currentTime, 'REALTIME');
                this.lastUpdate = now;
            }

            if (this.currentTime >= this.duration) {
                this.currentTime = this.duration;
                this.isPlaying = false;
                this.updatePlotData(this.currentTime, 'REALTIME');
                return;
            }

            this.rafId = requestAnimationFrame(loop);
        };

        this.rafId = requestAnimationFrame(loop);
    }

    pause(): void {
        this.isPlaying = false;
        if (this.rafId) {
            cancelAnimationFrame(this.rafId);
            this.rafId = undefined;
        }
    }

    seek(time: number): void {
        this.currentTime = time;
        this.updatePlotData(time, this.plotMode);
    }

    setPlaybackSpeed(speed: number): void {
        this.playbackSpeed = speed;
    }

    setPlotMode(mode: CSVPlotMode): void {
        this.plotMode = mode;
        if (mode === 'COMPLETE') {
            this.updatePlotData(this.duration, 'COMPLETE');
        } else {
            this.updatePlotData(this.currentTime, 'REALTIME');
        }
    }

    downloadLog(): void {
        // Already a CSV
    }
}
