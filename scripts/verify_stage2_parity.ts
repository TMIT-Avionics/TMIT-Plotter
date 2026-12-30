import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { DaemonSource } from '../app/sources/DaemonSource';
import { LegacySerialSource } from '../app/sources/LegacySerialSource';
import { latencyMetrics } from '../app/utils/latencyProbe';
import { parseStandardFlightTelemetry, SFT_PACKET_SIZE } from '../app/utils/parsers';

const TEST_PORT = 3099;
const FIXTURE_PATH = path.resolve(__dirname, '../fixtures/flight_clean.bin');

async function sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runStage2ParityTest() {
    console.log("==================================================================");
    console.log("STAGE 2 ACCEPTANCE CRITERIA: END-TO-END PARITY & LATENCY VERIFICATION");
    console.log("==================================================================");

    // 1. Ingest fixture through Legacy path
    console.log("\n[1/4] Ingesting flight_clean.bin through Legacy path...");
    const legacy = new LegacySerialSource(2000);
    const rawBuffer = fs.readFileSync(FIXTURE_PATH);
    const PACKET_SIZE = SFT_PACKET_SIZE;
    const totalPackets = Math.floor(rawBuffer.length / PACKET_SIZE);

    for (let i = 0; i < totalPackets; i++) {
        const slice = rawBuffer.subarray(i * PACKET_SIZE, (i + 1) * PACKET_SIZE);
        const arrayBuf = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer;
        const parsed = parseStandardFlightTelemetry(arrayBuf);
        if (parsed) {
            legacy.addData(
                parsed.time_s,
                parsed.computed_altitude,
                parsed.vel_z,
                parsed.accel_z,
                parsed.lat,
                parsed.lon,
                0,
                {
                    pressure: parsed.pressure,
                    temp: parsed.temperature,
                    ax: parsed.accel_x,
                    ay: parsed.accel_y,
                    az: parsed.accel_z,
                    gx: parsed.gyro_x,
                    gy: parsed.gyro_y,
                    fix: parsed.gps_fix,
                    sats: parsed.gps_fix,
                    bitmask: parsed.bitmask,
                    imu_ax: parsed.imu_accel_x,
                    imu_ay: parsed.imu_accel_y,
                    imu_az: parsed.imu_accel_z,
                }
            );
        }
    }
    const legacyData = legacy.getAlignedData();
    console.log(`✓ Legacy path processed ${legacyData[0].length} points.`);

    // 2. Launch Rust Daemon in Replay mode
    console.log(`\n[2/4] Spawning Rust Daemon with --replay flight_clean.bin on port ${TEST_PORT}...`);
    const daemonBin = path.resolve(__dirname, '../daemon/target/debug/daemon');
    
    // Ensure binary is built
    if (!fs.existsSync(daemonBin)) {
        throw new Error(`Daemon binary not found at ${daemonBin}. Please run cargo build in daemon/`);
    }

    const daemonProc = spawn(daemonBin, [
        '--port', TEST_PORT.toString(),
        '--replay', FIXTURE_PATH,
        '--rate', '100', // 100 Hz replay rate
    ], {
        stdio: ['ignore', 'pipe', 'pipe']
    });

    daemonProc.stderr.on('data', (d) => {
        // console.error(`[daemon] ${d.toString().trim()}`);
    });

    // Wait for daemon port to be ready
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
        try {
            const res = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
            if (res.ok) {
                ready = true;
                break;
            }
        } catch {
            await sleep(100);
        }
    }

    if (!ready) {
        daemonProc.kill('SIGKILL');
        throw new Error(`Failed to connect to daemon on port ${TEST_PORT}`);
    }
    console.log(`✓ Daemon is live and responsive.`);

    // 3. Connect DaemonSource over real WebSocket
    console.log("\n[3/4] Connecting DaemonSource over live WebSocket...");
    latencyMetrics.reset();
    const daemonSource = new DaemonSource({
        wsUrl: `ws://127.0.0.1:${TEST_PORT}/ws/live`,
        maxPoints: 2000,
    });

    let renderCount = 0;
    daemonSource.onRender(() => {
        renderCount++;
    });

    await daemonSource.connect();

    // Wait for all 120 packets to be received
    const maxWaitMs = 5000;
    const startWait = Date.now();
    while (daemonSource.getAlignedData()[0].length < totalPackets && (Date.now() - startWait) < maxWaitMs) {
        await sleep(50);
    }

    const daemonData = daemonSource.getAlignedData();
    console.log(`✓ DaemonSource received ${daemonData[0].length} packets over WebSocket (expected ${totalPackets}).`);

    // Clean up daemon process
    daemonSource.disconnect();
    daemonProc.kill('SIGTERM');

    // 4. Assert Float Precision Parity Across All Series
    console.log("\n[4/4] Verifying series-by-series parity between Daemon and Legacy...");
    const channelsToVerify = [
        { name: 'Time (s)', idx: 0, tol: 1e-4 },
        { name: 'Altitude (m)', idx: 1, tol: 1e-2 },
        { name: 'Velocity (m/s)', idx: 2, tol: 1e-2 },
        { name: 'Accel Z (G)', idx: 3, tol: 1e-2 },
        { name: 'Pressure (Pa)', idx: 14, tol: 1e-1 },
        { name: 'Temperature (°C)', idx: 15, tol: 1e-2 },
        { name: 'GPS Lat', idx: 27, tol: 1e-5 },
        { name: 'GPS Lon', idx: 28, tol: 1e-5 },
    ];

    if (daemonData[0].length !== legacyData[0].length) {
        throw new Error(`Sample count mismatch: Daemon has ${daemonData[0].length}, Legacy has ${legacyData[0].length}`);
    }

    let maxDiffs: Record<string, number> = {};
    for (const ch of channelsToVerify) {
        let maxDiff = 0;
        const dCol = daemonData[ch.idx] ?? [];
        const lCol = legacyData[ch.idx] ?? [];
        for (let i = 0; i < (daemonData[0]?.length ?? 0); i++) {
            const vDaemon = Number(dCol[i] ?? 0);
            const vLegacy = Number(lCol[i] ?? 0);
            const diff = Math.abs(vDaemon - vLegacy);
            if (diff > maxDiff) maxDiff = diff;
            if (diff > ch.tol) {
                throw new Error(
                    `Parity failure in ${ch.name} at sample #${i}: daemon=${vDaemon}, legacy=${vLegacy}, diff=${diff} > tol=${ch.tol}`
                );
            }
        }
        maxDiffs[ch.name] = maxDiff;
        console.log(`  ✓ ${ch.name.padEnd(20)}: 100% match (max diff = ${maxDiff.toExponential(2)})`);
    }

    // Report parse-to-draw latency against Stage 0 baseline and 5 ms budget
    const stats = latencyMetrics.getStats();
    console.log("\n==================================================================");
    console.log("PARSE-TO-DRAW LATENCY REPORT (BUDGET: 5.00 ms):");
    console.log(`  Sample Count: ${stats.count}`);
    console.log(`  p50 Latency:  ${stats.p50} ms`);
    console.log(`  p95 Latency:  ${stats.p95} ms (Target < 5.0 ms)`);
    console.log(`  p99 Latency:  ${stats.p99} ms (Target < 5.0 ms)`);
    console.log("==================================================================");

    if (parseFloat(stats.p95) >= 5.0) {
        throw new Error(`p95 parse-to-draw latency exceeded 5 ms: ${stats.p95} ms`);
    }

    console.log("\nSTAGE 2 ACCEPTANCE CRITERIA VERIFIED SUCCESSFULLY! ✓\n");
}

runStage2ParityTest().catch((err) => {
    console.error("\nFATAL ERROR in Stage 2 Parity Test:", err);
    process.exit(1);
});
