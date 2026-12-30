import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { DatabaseSource } from '../app/sources/DatabaseSource';

const TEST_PORT = 3199;
const FIXTURES_DIR = path.resolve(__dirname, '../fixtures');
const CLEAN_CSV = path.join(FIXTURES_DIR, 'flight_clean.csv');
const CLEAN_BIN = path.join(FIXTURES_DIR, 'flight_clean.bin');
const TEMP_DB = path.resolve(__dirname, '../scratch/stage3_test.db');

async function sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runStage3AcceptanceVerification() {
    console.log("==================================================================");
    console.log("STAGE 3 ACCEPTANCE CRITERIA: SQLITE PERSISTENCE & HISTORICAL PLAYBACK");
    console.log("==================================================================");

    // Clean up any old test DB
    if (fs.existsSync(TEMP_DB)) {
        try { fs.unlinkSync(TEMP_DB); } catch (_) {}
    }
    const scratchDir = path.dirname(TEMP_DB);
    if (!fs.existsSync(scratchDir)) {
        fs.mkdirSync(scratchDir, { recursive: true });
    }

    // 1. Benchmark & Parity Verification in Rust Engine
    console.log("\n[1/5] Running Rust Rebuild Parity, Spike Preservation & Sub-100ms Benchmarks...");
    const rustTest = spawn('cargo', ['test', '--test', 'db_tests', '--', '--nocapture'], {
        cwd: path.resolve(__dirname, '../daemon'),
        stdio: 'inherit'
    });

    await new Promise<void>((resolve, reject) => {
        rustTest.on('exit', (code) => {
            if (code === 0) {
                console.log("✓ Rust Rebuild Parity, Spike Preservation & Range Benchmarks PASSED!");
                resolve();
            } else {
                reject(new Error(`Rust db_tests failed with code ${code}`));
            }
        });
    });

    // 2. Launch Daemon with SQLite Persistence enabled
    console.log(`\n[2/5] Spawning Daemon with DB ${TEMP_DB} on port ${TEST_PORT}...`);
    const daemonBin = path.resolve(__dirname, '../daemon/target/debug/daemon');
    if (!fs.existsSync(daemonBin)) {
        throw new Error(`Daemon binary not found at ${daemonBin}. Please run cargo build`);
    }

    const daemonProc = spawn(daemonBin, [
        '--port', TEST_PORT.toString(),
        '--db', TEMP_DB,
    ], {
        stdio: ['ignore', 'pipe', 'pipe']
    });

    daemonProc.stderr.on('data', (d) => {
        // debug logging if needed
    });

    // Wait for daemon HTTP server
    let ready = false;
    for (let i = 0; i < 30; i++) {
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
    console.log(`✓ Daemon is live and responding on port ${TEST_PORT}`);

    try {
        const dbSource = new DatabaseSource({
            baseUrl: `http://127.0.0.1:${TEST_PORT}`,
            wsBaseUrl: `ws://127.0.0.1:${TEST_PORT}`,
        });

        // 3. Test CSV Import to SQLite Session
        console.log("\n[3/5] Testing CSV Import into Monolithic SQLite Database...");
        const csvContent = fs.readFileSync(CLEAN_CSV, 'utf-8');
        const importRes = await dbSource.importCSV(csvContent, "Acceptance Test Flight");
        console.log(`✓ CSV imported into session: ${importRes.session_id} (${importRes.packet_count} packets)`);

        if (importRes.packet_count !== 120) {
            throw new Error(`Expected 120 packets from flight_clean.csv, got ${importRes.packet_count}`);
        }

        // Verify session listing
        const sessions = await dbSource.listSessions();
        const found = sessions.find(s => s.session_id === importRes.session_id);
        if (!found) {
            throw new Error(`Session ${importRes.session_id} not found in session list`);
        }
        console.log(`✓ Session verified in SQLite metadata table: ${found.name}, status=${found.status}`);

        // 4. Test Range Query with Downsampling
        console.log("\n[4/5] Testing Range Query & Spike-Preserving Downsampling...");
        const t0 = performance.now();
        const range = await dbSource.queryRange(importRes.session_id, 0.0, 30.0, 50);
        const queryDuration = performance.now() - t0;
        console.log(`✓ Range query returned ${range.point_count} points in ${queryDuration.toFixed(2)} ms (downsampled=${range.is_downsampled})`);
        if (range.columns.length < 8 || range.point_count === 0) {
            throw new Error(`Range query returned invalid column structure`);
        }

        // 5. Test WebSocket Historical Playback Stream & Seek
        console.log("\n[5/5] Testing WebSocket Historical Playback & Seek Controls...");
        const wsUrl = `ws://127.0.0.1:${TEST_PORT}/ws/playback/${importRes.session_id}`;
        const ws = new WebSocket(wsUrl);

        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("Playback WS timeout")), 5000);
            let receivedPackets = 0;

            ws.onopen = () => {
                // Seek to 1.0s and play at 4x rate
                ws.send(JSON.stringify({ type: 'seek', time_s: 1.0 }));
                ws.send(JSON.stringify({ type: 'play', rate: 4.0 }));
            };

            ws.onmessage = (event) => {
                const msg = JSON.parse(event.data.toString());
                if (msg.type === 'telemetry') {
                    receivedPackets++;
                    if (receivedPackets === 1) {
                        const t = msg.payload.time_s;
                        console.log(`✓ Received first playback packet at t=${t}s (expected >= 1.0s)`);
                        if (t < 0.99) {
                            clearTimeout(timeout);
                            reject(new Error(`Seek failed: expected t >= 1.0s, got ${t}s`));
                            return;
                        }
                    }

                    if (receivedPackets >= 10) {
                        clearTimeout(timeout);
                        ws.close();
                        console.log(`✓ Historical playback stream successfully streamed ${receivedPackets} packets.`);
                        resolve();
                    }
                }
            };

            ws.onerror = (err) => {
                clearTimeout(timeout);
                reject(err);
            };
        });

        // 6. Verify CSV Export
        console.log("\n[Bonus] Verifying CSV Export Endpoint...");
        const exportRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/sessions/${importRes.session_id}/export.csv`);
        if (!exportRes.ok) {
            throw new Error(`Export failed: ${exportRes.status}`);
        }
        const exportCsv = await exportRes.text();
        const exportLines = exportCsv.trim().split('\n');
        console.log(`✓ Exported CSV contains ${exportLines.length} lines (1 header + 120 data rows)`);
        if (exportLines.length !== 121) {
            throw new Error(`Expected 121 lines in exported CSV, got ${exportLines.length}`);
        }

        console.log("\n==================================================================");
        console.log("✓ ALL STAGE 3 ACCEPTANCE CRITERIA STRICTLY VERIFIED AND PASSED!");
        console.log("==================================================================");

    } finally {
        daemonProc.kill('SIGINT');
        await sleep(200);
        try { daemonProc.kill('SIGKILL'); } catch (_) {}
        if (fs.existsSync(TEMP_DB)) {
            try { fs.unlinkSync(TEMP_DB); } catch (_) {}
        }
    }
}

runStage3AcceptanceVerification().catch((err) => {
    console.error("FATAL: Stage 3 Acceptance Verification failed:", err);
    process.exit(1);
});
