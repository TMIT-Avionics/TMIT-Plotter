import fs from 'fs';
import path from 'path';
import { parseStandardFlightTelemetry, SFT_PACKET_SIZE } from '../app/utils/parsers';
import { latencyMetrics } from '../app/utils/latencyProbe';

const fixturesDir = path.join(__dirname, '..', 'fixtures');

const fixtureSets = [
    'flight_clean',
    'flight_packet_loss',
    'flight_out_of_order',
    'flight_stuck_sensors',
    'flight_extreme_dynamics',
    'flight_pad_idle',
    'flight_post_landing'
];

let totalTested = 0;
let totalPassed = 0;

for (const name of fixtureSets) {
    const binPath = path.join(fixturesDir, `${name}.bin`);
    const oraclePath = path.join(fixturesDir, `${name}_oracle.jsonl`);

    const binBuf = fs.readFileSync(binPath);
    const oracleLines = fs.readFileSync(oraclePath, 'utf-8').trim().split('\n');

    const packetCount = Math.floor(binBuf.length / SFT_PACKET_SIZE);
    if (packetCount !== oracleLines.length) {
        throw new Error(`Packet count mismatch in ${name}: bin=${packetCount}, oracle=${oracleLines.length}`);
    }

    for (let i = 0; i < packetCount; i++) {
        const offset = i * SFT_PACKET_SIZE;
        const slice = binBuf.subarray(offset, offset + SFT_PACKET_SIZE);
        const arrayBuf = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer;

        const parsed = parseStandardFlightTelemetry(arrayBuf);
        if (!parsed) {
            throw new Error(`Failed to parse packet #${i} in ${name}`);
        }

        const oracleObj = JSON.parse(oracleLines[i]);

        // Validate key fields match exactly
        if (parsed.timestamp !== oracleObj.timestamp) {
            throw new Error(`Timestamp mismatch at packet ${i} in ${name}: ${parsed.timestamp} vs ${oracleObj.timestamp}`);
        }
        if (Math.abs(parsed.time_s - oracleObj.time_s) > 1e-6) {
            throw new Error(`time_s mismatch at packet ${i} in ${name}`);
        }
        if (parsed.bitmask !== oracleObj.bitmask) {
            throw new Error(`Bitmask mismatch at packet ${i} in ${name}`);
        }
        if (parsed.gps_lat !== oracleObj.gps_lat || parsed.gps_lon !== oracleObj.gps_lon) {
            throw new Error(`GPS raw mismatch at packet ${i} in ${name}`);
        }
        if (Math.abs(parsed.lat - oracleObj.lat) > 1e-6 || Math.abs(parsed.lon - oracleObj.lon) > 1e-6) {
            throw new Error(`GPS decimal degrees mismatch at packet ${i} in ${name}`);
        }
        if (parsed.gps_fix !== oracleObj.gps_fix) {
            throw new Error(`GPS fix mismatch at packet ${i} in ${name}`);
        }

        totalTested++;
        totalPassed++;
    }
    console.log(`✓ ${name}: ${packetCount} packets verified deterministically against oracle.`);
}

// -------------------------------------------------------------------
// TEST 1: NaN and Infinity sanitization in TypeScript parser
// -------------------------------------------------------------------
const testBuf = new ArrayBuffer(SFT_PACKET_SIZE);
const testView = new DataView(testBuf);
testView.setFloat32(5, NaN, true); // pressure offset
testView.setFloat32(37, Infinity, true); // computed_altitude offset
testView.setFloat32(82, -Infinity, true); // gyro_z offset

const parsedSanitized = parseStandardFlightTelemetry(testBuf);
if (!parsedSanitized || parsedSanitized.pressure !== 0 || parsedSanitized.computed_altitude !== 0 || parsedSanitized.gyro_z !== 0) {
    throw new Error("NaN/Infinity sanitization test failed in TypeScript parser!");
}
console.log("✓ NaN and Infinity sanitization test passed (sanitized to 0.0).");

// -------------------------------------------------------------------
// TEST 2: Latency probe memory leak test (100,000 cycles)
// -------------------------------------------------------------------
// Simulate window environment for Node.js test
if (typeof (global as any).window === 'undefined') {
    (global as any).window = {};
}

latencyMetrics.reset();
for (let i = 0; i < 100000; i++) {
    const id = `probe_${i}`;
    latencyMetrics.logStart(id);
    latencyMetrics.logEnd(id);
}

const remainingKeys = (global as any).window.__LATENCY_PROBE__ ? (global as any).window.__LATENCY_PROBE__.size : 0;
if (remainingKeys !== 0) {
    throw new Error(`Latency probe memory leak detected: ${remainingKeys} keys left in map!`);
}
const stats = latencyMetrics.getStats();
if (stats.count !== 1000) {
    throw new Error(`Ring buffer count mismatch: expected 1000, got ${stats.count}`);
}
console.log(`✓ Latency probe zero-leak endurance test passed (100,000 cycles, 0 remaining keys, buffer capped at 1000).`);

// -------------------------------------------------------------------
// TEST 3: WGS84 Geodetic bounds test
// -------------------------------------------------------------------
const cleanBin = fs.readFileSync(path.join(fixturesDir, 'flight_clean.bin'));
const cleanCount = Math.floor(cleanBin.length / SFT_PACKET_SIZE);
for (let i = 0; i < cleanCount; i++) {
    const slice = cleanBin.subarray(i * SFT_PACKET_SIZE, (i + 1) * SFT_PACKET_SIZE);
    const arrayBuf = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer;
    const p = parseStandardFlightTelemetry(arrayBuf)!;
    if (p.lat < -90 || p.lat > 90 || p.lon < -180 || p.lon > 180) {
        throw new Error(`Geodetic bounds violated: lat=${p.lat}, lon=${p.lon}`);
    }
}
console.log("✓ WGS84 Geodetic bounds test passed (-90 <= lat <= 90, -180 <= lon <= 180).");

console.log(`\nALL CHECKS PASSED: ${totalPassed}/${totalTested} fixture packets and all stress tests verified successfully.`);
