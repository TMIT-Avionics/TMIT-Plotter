// High-performance, zero-leak latency probe utility for telemetry rendering pipeline

const MAX_SAMPLES = 1000;
const ringBuffer = new Float64Array(MAX_SAMPLES);
let writeIndex = 0;
let totalSamples = 0;

export const latencyMetrics = {
    logStart(id: string) {
        if (typeof window === 'undefined') return;
        if (!window.__LATENCY_PROBE__) {
            window.__LATENCY_PROBE__ = new Map<string, number>();
        }
        window.__LATENCY_PROBE__.set(id, performance.now());

        // Garbage collection safeguard: if unmatched probes exceed 100, prune entries older than 2s
        if (window.__LATENCY_PROBE__.size > 100) {
            const now = performance.now();
            for (const [k, startTime] of window.__LATENCY_PROBE__.entries()) {
                if (now - startTime > 2000) {
                    window.__LATENCY_PROBE__.delete(k);
                }
            }
        }
    },

    logEnd(id: string) {
        if (typeof window === 'undefined' || !window.__LATENCY_PROBE__) return;
        const startTime = window.__LATENCY_PROBE__.get(id);
        if (startTime === undefined) return;

        // Delete immediately to prevent memory leak
        window.__LATENCY_PROBE__.delete(id);

        const duration = performance.now() - startTime;

        // Write to ring buffer with zero allocations
        ringBuffer[writeIndex] = duration;
        writeIndex = (writeIndex + 1) % MAX_SAMPLES;
        if (totalSamples < MAX_SAMPLES) totalSamples++;
    },

    recordDuration(durationMs: number) {
        ringBuffer[writeIndex] = durationMs;
        writeIndex = (writeIndex + 1) % MAX_SAMPLES;
        if (totalSamples < MAX_SAMPLES) totalSamples++;
    },

    getStats() {
        if (totalSamples === 0) return { p50: "0.00", p95: "0.00", p99: "0.00", count: 0 };
        const count = totalSamples;
        const activeSamples = Array.from(ringBuffer.subarray(0, count));
        activeSamples.sort((a, b) => a - b);

        const p50 = activeSamples[Math.floor(count * 0.50)];
        const p95 = activeSamples[Math.floor(count * 0.95)];
        const p99 = activeSamples[Math.floor(count * 0.99)];
        return {
            p50: p50.toFixed(2),
            p95: p95.toFixed(2),
            p99: p99.toFixed(2),
            count
        };
    },

    reset() {
        writeIndex = 0;
        totalSamples = 0;
        if (typeof window !== 'undefined' && window.__LATENCY_PROBE__) {
            window.__LATENCY_PROBE__.clear();
        }
    }
};

declare global {
    interface Window {
        __LATENCY_PROBE__: Map<string, number>;
    }
}
