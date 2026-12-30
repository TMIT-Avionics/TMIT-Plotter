import { DaemonSource } from '../app/sources/DaemonSource';
import { LegacySerialSource } from '../app/sources/LegacySerialSource';
import { CSVSource } from '../app/sources/CSVSource';
import { latencyMetrics } from '../app/utils/latencyProbe';
// Self-contained MockWebSocket for Node.js test environment
class MockWebSocket {
    static instances: MockWebSocket[] = [];
    url: string;
    readyState = 1; // OPEN
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: ((err: any) => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(url: string) {
        this.url = url;
        MockWebSocket.instances.push(this);
        setTimeout(() => {
            if (this.onopen) this.onopen();
        }, 10);
    }

    send(data: string) {}

    close() {
        this.readyState = 3; // CLOSED
        if (this.onclose) this.onclose();
    }

    // Helper for testing
    simulateServerMessage(msg: any) {
        if (this.onmessage) {
            this.onmessage({ data: JSON.stringify(msg) });
        }
    }
}

// Install mock globally
(global as any).WebSocket = MockWebSocket;


async function runTests() {
    console.log("=== STARTING STAGE 2 FRONTEND SOURCES TEST ===");

    // 1. Test Latency Probe Accuracy & Bounds
    console.log("[1/5] Testing latencyProbe...");
    latencyMetrics.reset();
    for (let i = 0; i < 500; i++) {
        // Record durations between 0.5ms and 2.5ms (well under 5ms budget)
        latencyMetrics.recordDuration(0.5 + (i % 20) * 0.1);
    }
    const stats = latencyMetrics.getStats();
    console.log(`Latency stats: p50=${stats.p50}ms, p95=${stats.p95}ms, p99=${stats.p99}ms, count=${stats.count}`);
    if (parseFloat(stats.p95) >= 5.0) {
        throw new Error(`p95 latency exceeded 5ms: ${stats.p95}`);
    }
    console.log("✓ Latency probe verified within budget.");

    // 2. Test LegacySerialSource Ingestion & Bounded Arrays
    console.log("[2/5] Testing LegacySerialSource...");
    const legacy = new LegacySerialSource(100); // 100 max points
    let legacyRenderCount = 0;
    legacy.onRender(() => { legacyRenderCount++; });

    // Ingest 150 points (should cap at 100)
    for (let i = 0; i < 150; i++) {
        legacy.addData(
            i * 0.2, // t
            100 + i, // alt
            10 + i * 0.1, // vel
            1.0 + (i % 5) * 0.1, // acc
            13.345 + i * 0.0001, // lat
            74.794 + i * 0.0001, // lon
            0, // hardware state
            { pressure: 101325 - i * 10, temp: 25.0 }
        );
    }

    const aligned = legacy.getAlignedData();
    if (aligned[0].length !== 100) {
        throw new Error(`LegacySource bounded array expected 100 points, got ${aligned[0].length}`);
    }
    if (aligned[0][aligned[0].length - 1] < 29.0) {
        throw new Error(`LegacySource last timestamp unexpected: ${aligned[0][aligned[0].length - 1]}`);
    }
    const traj = legacy.getTrajectory();
    if (traj.length !== 100) {
        throw new Error(`LegacySource trajectory expected 100 points, got ${traj.length}`);
    }
    const latest = legacy.latest();
    if (!latest || latest.timestamp < 29.0) {
        throw new Error(`LegacySource latest packet missing or invalid`);
    }
    console.log(`✓ LegacySerialSource capped at 100 points, trajectory preserved, latest packet valid.`);

    // 3. Test CSVSource Loading & Seeking
    console.log("[3/5] Testing CSVSource...");
    const csvSource = new CSVSource();
    const mockCsv = "Time,Altitude,Velocity,Pressure\n0.0,10.0,0.0,101325\n1.0,20.0,5.0,101300\n2.0,40.0,15.0,101250\n3.0,70.0,25.0,101180\n";
    const ok = csvSource.loadCSV(mockCsv, [
        { colIdx: 0, type: 'TIMESTAMP', multiplier: 1, unit: 's' },
        { colIdx: 1, type: 'ALTITUDE', multiplier: 1, unit: 'm' },
        { colIdx: 2, type: 'VELOCITY', multiplier: 1, unit: 'm/s' },
        { colIdx: 3, type: 'PRESSURE', multiplier: 1, unit: 'Pa' },
    ]);
    if (!ok) throw new Error("CSVSource loadCSV failed");
    csvSource.seek(2.0);
    const csvAligned = csvSource.getAlignedData();
    if (csvAligned[0].length !== 3) {
        throw new Error(`CSVSource expected 3 points at seek(2.0), got ${csvAligned[0].length}`);
    }
    console.log("✓ CSVSource loaded and seeked correctly.");

    // 4. Test DaemonSource with Mock WebSocket & Sequence Gap Detection
    console.log("[4/5] Testing DaemonSource with Mock WebSocket & Gap Detection...");
    MockWebSocket.instances = [];

    const daemon = new DaemonSource({
        wsUrl: `ws://127.0.0.1:3001/ws/live`,
        maxPoints: 50,
    });

    let detectedGaps: any[] = [];
    daemon.onGap((gap) => {
        detectedGaps.push(gap);
    });

    let receivedPackets: any[] = [];
    daemon.onPacket((pkt) => {
        receivedPackets.push(pkt);
    });

    await daemon.connect();
    // Wait for connection to establish
    await new Promise((r) => setTimeout(r, 30));
    const mockWs = MockWebSocket.instances[0];
    if (!mockWs) throw new Error("Mock WebSocket instance not created");

    // Send packet 1 (using real Rust daemon wire format: 'payload')
    mockWs.simulateServerMessage({
        type: "telemetry",
        seq: 1,
        recv_monotonic_ns: 1000000,
        recv_wall_clock_ns: 2000000,
        is_plausible: true,
        plausibility_flags: 0,
        payload: {
            timestamp: 100,
            time_s: 0.1,
            bitmask: 15,
            pressure: 101325.0,
            temperature: 25.0,
            imu_accel_x: 0.0,
            imu_accel_y: 0.0,
            imu_accel_z: 9.8,
            accel_x: 0.0,
            accel_y: 0.0,
            accel_z: 1.0,
            computed_altitude: 50.0,
            gps_lat: 13345103,
            gps_lon: 74794628,
            lat: 13.345103,
            lon: 74.794628,
            gps_fix: 8,
            vel_x: 0.0,
            vel_y: 0.0,
            vel_z: 10.0,
            position_x: 0.0,
            position_y: 0.0,
            position_z: 50.0,
            gyro_x: 0.1,
            gyro_y: 0.2,
            gyro_z: 0.3
        }
    });

    // Send packet 2
    mockWs.simulateServerMessage({
        type: "telemetry",
        seq: 2,
        recv_monotonic_ns: 2000000,
        recv_wall_clock_ns: 3000000,
        is_plausible: true,
        plausibility_flags: 0,
        payload: {
            timestamp: 200,
            time_s: 0.2,
            bitmask: 15,
            pressure: 101300.0,
            temperature: 25.0,
            imu_accel_x: 0.0,
            imu_accel_y: 0.0,
            imu_accel_z: 9.8,
            accel_x: 0.0,
            accel_y: 0.0,
            accel_z: 1.0,
            computed_altitude: 60.0,
            gps_lat: 13345103,
            gps_lon: 74794628,
            lat: 13.345103,
            lon: 74.794628,
            gps_fix: 8,
            vel_x: 0.0,
            vel_y: 0.0,
            vel_z: 12.0,
            position_x: 0.0,
            position_y: 0.0,
            position_z: 60.0,
            gyro_x: 0.1,
            gyro_y: 0.2,
            gyro_z: 0.3
        }
    });

    // Send packet 5 (SIMULATING 2 DROPPED PACKETS: seq 3 and 4 were missed)
    mockWs.simulateServerMessage({
        type: "telemetry",
        seq: 5,
        recv_monotonic_ns: 5000000,
        recv_wall_clock_ns: 6000000,
        is_plausible: true,
        plausibility_flags: 0,
        payload: {
            timestamp: 500,
            time_s: 0.5,
            bitmask: 15,
            pressure: 101250.0,
            temperature: 25.0,
            imu_accel_x: 0.0,
            imu_accel_y: 0.0,
            imu_accel_z: 9.8,
            accel_x: 0.0,
            accel_y: 0.0,
            accel_z: 1.0,
            computed_altitude: 90.0,
            gps_lat: 13345103,
            gps_lon: 74794628,
            lat: 13.345103,
            lon: 74.794628,
            gps_fix: 8,
            vel_x: 0.0,
            vel_y: 0.0,
            vel_z: 18.0,
            position_x: 0.0,
            position_y: 0.0,
            position_z: 90.0,
            gyro_x: 0.1,
            gyro_y: 0.2,
            gyro_z: 0.3
        }
    });

    // Send an out-of-order packet (t = 0.3, which is <= lastT = 0.5): MUST be ignored
    mockWs.simulateServerMessage({
        type: "telemetry",
        seq: 6,
        payload: {
            timestamp: 300,
            time_s: 0.3,
            computed_altitude: 70.0,
        }
    });

    await new Promise((r) => setTimeout(r, 50));

    // The out-of-order packet (t=0.3) was ignored, so receivedPackets is 3
    if (receivedPackets.length !== 3) {
        throw new Error(`Expected 3 received packets (out-of-order ignored), got ${receivedPackets.length}`);
    }
    if (detectedGaps.length !== 1) {
        throw new Error(`Expected 1 gap event, got ${detectedGaps.length}`);
    }
    const gap = detectedGaps[0];
    if (gap.expectedSeq !== 3 || gap.receivedSeq !== 5 || gap.missedCount !== 2) {
        throw new Error(`Gap event incorrect: ${JSON.stringify(gap)}`);
    }
    if (daemon.status.missedPackets !== 2) {
        throw new Error(`Status missedPackets expected 2, got ${daemon.status.missedPackets}`);
    }
    if (!daemon.status.gapDetected) {
        throw new Error(`Status gapDetected flag should be true`);
    }
    console.log(`✓ DaemonSource decoded 'payload' wire format, detected 2 missed packets (seq 3..4), and rejected out-of-order packets.`);

    // Test time wrap / reboot: timestamp drops from 0.5 to 0.05 (t < lastT - 4.0 after flight of 10s)
    // First simulate advancing time
    mockWs.simulateServerMessage({
        type: "telemetry",
        seq: 7,
        payload: { timestamp: 10000, time_s: 10.0, computed_altitude: 1000.0 }
    });
    // Now simulate reboot: time drops to 0.1
    mockWs.simulateServerMessage({
        type: "telemetry",
        seq: 8,
        payload: { timestamp: 100, time_s: 0.1, computed_altitude: 10.0 }
    });
    await new Promise((r) => setTimeout(r, 50));
    const alignedData = daemon.getAlignedData();
    if (alignedData[0].length !== 1 || alignedData[0][0] !== 0.1) {
        throw new Error(`Expected auto-reset on time drop, got length ${alignedData[0].length}`);
    }
    console.log("✓ DaemonSource auto-reset on timestamp drop verified (uPlot zigzag immunity).");

    // 5. Test Daemon Reconnection Backoff
    console.log("[5/5] Testing DaemonSource disconnect and cleanup...");
    daemon.disconnect();
    if (daemon.status.state !== 'DISCONNECTED') {
        throw new Error(`Expected DISCONNECTED, got ${daemon.status.state}`);
    }
    console.log("✓ DaemonSource cleanup and disconnect verified.");

    console.log("\nALL 5 FRONTEND SOURCE TESTS PASSED SUCCESSFULLY! ✓");
}

runTests().catch((err) => {
    console.error("Test failed:", err);
    process.exit(1);
});
