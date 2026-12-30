import fs from 'fs';
import path from 'path';
import { parseStandardFlightTelemetry, SFT_PACKET_SIZE, StandardFlightTelemetry } from '../app/utils/parsers';

const fixturesDir = path.join(__dirname, '..', 'fixtures');
if (!fs.existsSync(fixturesDir)) fs.mkdirSync(fixturesDir, { recursive: true });

export interface PacketInput {
    timestamp?: number;
    bitmask?: number;
    pressure?: number;
    temperature?: number;
    imu_accel_x?: number;
    imu_accel_y?: number;
    imu_accel_z?: number;
    accel_x?: number;
    accel_y?: number;
    accel_z?: number;
    computed_altitude?: number;
    gps_lat?: number;
    gps_lon?: number;
    gps_fix?: number;
    vel_x?: number;
    vel_y?: number;
    vel_z?: number;
    position_x?: number;
    position_y?: number;
    position_z?: number;
    gyro_x?: number;
    gyro_y?: number;
    gyro_z?: number;
}

export function createBinaryPacket(data: PacketInput): Buffer {
    const buffer = new ArrayBuffer(SFT_PACKET_SIZE);
    const view = new DataView(buffer);
    let offset = 0;

    view.setUint32(offset, data.timestamp ?? 0, true); offset += 4;
    view.setUint8(offset, data.bitmask ?? 0); offset += 1;
    view.setFloat32(offset, data.pressure ?? 101325.0, true); offset += 4;
    view.setFloat32(offset, data.temperature ?? 25.0, true); offset += 4;

    view.setFloat32(offset, data.imu_accel_x ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.imu_accel_y ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.imu_accel_z ?? 9.81, true); offset += 4;

    view.setFloat32(offset, data.accel_x ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.accel_y ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.accel_z ?? 9.81, true); offset += 4;

    view.setFloat32(offset, data.computed_altitude ?? 0.0, true); offset += 4;

    view.setInt32(offset, data.gps_lat ?? 133451030, true); offset += 4;
    view.setInt32(offset, data.gps_lon ?? 747946280, true); offset += 4;
    view.setUint8(offset, data.gps_fix ?? 12); offset += 1;

    view.setFloat32(offset, data.vel_x ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.vel_y ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.vel_z ?? 0.0, true); offset += 4;

    view.setFloat32(offset, data.position_x ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.position_y ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.position_z ?? 0.0, true); offset += 4;

    view.setFloat32(offset, data.gyro_x ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.gyro_y ?? 0.0, true); offset += 4;
    view.setFloat32(offset, data.gyro_z ?? 0.0, true); offset += 4;

    return Buffer.from(buffer);
}

const CSV_HEADER = "timestamp,bitmask,pressure,temperature,imu_accel_x,imu_accel_y,imu_accel_z,accel_x,accel_y,accel_z,computed_altitude,gps_lat,gps_lon,gps_fix,vel_x,vel_y,vel_z,position_x,position_y,position_z,gyro_x,gyro_y,gyro_z";

function packetToCSV(p: StandardFlightTelemetry): string {
    return [
        p.timestamp,
        p.bitmask,
        p.pressure.toFixed(2),
        p.temperature.toFixed(2),
        p.imu_accel_x.toFixed(4),
        p.imu_accel_y.toFixed(4),
        p.imu_accel_z.toFixed(4),
        p.accel_x.toFixed(4),
        p.accel_y.toFixed(4),
        p.accel_z.toFixed(4),
        p.computed_altitude.toFixed(2),
        p.gps_lat,
        p.gps_lon,
        p.gps_fix,
        p.vel_x.toFixed(3),
        p.vel_y.toFixed(3),
        p.vel_z.toFixed(3),
        p.position_x.toFixed(3),
        p.position_y.toFixed(3),
        p.position_z.toFixed(3),
        p.gyro_x.toFixed(3),
        p.gyro_y.toFixed(3),
        p.gyro_z.toFixed(3)
    ].join(',');
}

function saveFixture(name: string, packets: Buffer[]) {
    // 1. Binary file
    const binaryData = Buffer.concat(packets);
    fs.writeFileSync(path.join(fixturesDir, `${name}.bin`), binaryData);

    // 2. Oracle JSONL and CSV
    const oracleRows: string[] = [];
    const csvRows: string[] = [CSV_HEADER];

    for (let i = 0; i < packets.length; i++) {
        const rawBuf = packets[i];
        const arrayBuf = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength) as ArrayBuffer;
        const parsed = parseStandardFlightTelemetry(arrayBuf);
        if (parsed) {
            oracleRows.push(JSON.stringify(parsed));
            csvRows.push(packetToCSV(parsed));
        }
    }

    fs.writeFileSync(path.join(fixturesDir, `${name}_oracle.jsonl`), oracleRows.join('\n'));
    fs.writeFileSync(path.join(fixturesDir, `${name}.csv`), csvRows.join('\n'));
    console.log(`Saved fixture: ${name} (${packets.length} packets)`);
}

// -------------------------------------------------------------
// Flight Simulation Generator Helper
// -------------------------------------------------------------
function generateNominalSequence(totalSteps: number = 120): PacketInput[] {
    const list: PacketInput[] = [];
    const baseLat = 133451030; // 13.345103 deg * 1e7
    const baseLon = 747946280; // 74.794628 deg * 1e7
    const padMSL = 60.0; // Pad is 60m above MSL
    let altPad = 0.0;
    let velZ = 0.0;
    let posX = 0.0;
    let posY = 0.0;

    for (let i = 0; i < totalSteps; i++) {
        const t = i * 0.2; // 5 Hz -> 200 ms
        const timestamp = Math.round(t * 1000);
        let bitmask = 0b00000001; // Primary IMU ON
        let imu_az = 9.81;
        let accel_z = 9.81;
        let pressure = 101325.0 * Math.pow(1.0 - 2.2558e-5 * (padMSL + altPad), 5.2559);
        let temp = 28.0 - (altPad * 0.0065);
        let gyro_z = 0.0;
        let sats = 12;

        if (t < 2.0) {
            // Pad idle
            bitmask = 0b00000011; // Sensors ON
            imu_az = 9.81;
            accel_z = 9.81;
            velZ = 0;
            altPad = 0;
        } else if (t < 6.0) {
            // Boost phase (4s, 5G burn)
            bitmask = 0b00000111;
            const burnT = t - 2.0;
            accel_z = 45.0; // ~4.5G net acceleration
            imu_az = 45.0 + 9.81;
            velZ = accel_z * burnT;
            altPad = 0.5 * accel_z * burnT * burnT;
            posX = burnT * 1.5;
            posY = burnT * 3.0;
            gyro_z = 120.0; // spinning under burn
        } else if (t < 14.0) {
            // Coasting ascent to apogee
            bitmask = 0b00000111;
            const coastT = t - 6.0;
            const v0 = 45.0 * 4.0; // 180 m/s at burnout
            const h0 = 0.5 * 45.0 * 16.0; // 360 m at burnout
            velZ = v0 - 9.81 * coastT;
            altPad = h0 + v0 * coastT - 0.5 * 9.81 * coastT * coastT;
            accel_z = -9.81;
            imu_az = 0.0; // free fall
            posX = 6.0 + coastT * 3.0;
            posY = 12.0 + coastT * 6.0;
            gyro_z = Math.max(0, 120.0 - coastT * 15.0);
        } else if (t < 19.0) {
            // Drogue descent (-15 m/s)
            bitmask = 0b00001111; // Recovery event flag
            const drogueT = t - 14.0;
            const apogeeAlt = 1019.0;
            velZ = -15.0;
            altPad = Math.max(0, apogeeAlt - 15.0 * drogueT);
            accel_z = 0.0;
            imu_az = 9.81;
            posX = 30.0 + drogueT * 1.0;
            posY = 60.0 + drogueT * 2.0;
            gyro_z = 5.0;
        } else if (t < 23.0) {
            // Main chute descent (-5 m/s)
            bitmask = 0b00011111;
            const mainT = t - 19.0;
            const startMainAlt = 1019.0 - (15.0 * 5.0); // 944m
            velZ = -5.0;
            altPad = Math.max(0, startMainAlt - 5.0 * mainT);
            accel_z = 0.0;
            imu_az = 9.81;
            posX = 35.0 + mainT * 0.5;
            posY = 70.0 + mainT * 1.0;
            gyro_z = 1.0;
        } else {
            // Landed
            bitmask = 0b00111111; // Landed flag
            velZ = 0.0;
            altPad = 0.0;
            accel_z = 9.81;
            imu_az = 9.81;
            gyro_z = 0.0;
        }

        // GPS coordinates from pad offset
        const latOffset = Math.round((posY / 111139.0) * 1e7);
        const lonOffset = Math.round((posX / (111139.0 * Math.cos(13.345 * Math.PI / 180))) * 1e7);

        list.push({
            timestamp,
            bitmask,
            pressure,
            temperature: temp,
            imu_accel_x: 0.1 * Math.sin(t),
            imu_accel_y: 0.1 * Math.cos(t),
            imu_accel_z: imu_az,
            accel_x: 0.05 * Math.sin(t),
            accel_y: 0.05 * Math.cos(t),
            accel_z,
            computed_altitude: padMSL + altPad, // MSL reference
            gps_lat: baseLat + latOffset,
            gps_lon: baseLon + lonOffset,
            gps_fix: sats,
            vel_x: t < 2 ? 0 : 2.0,
            vel_y: t < 2 ? 0 : 4.0,
            vel_z: velZ,
            position_x: posX,
            position_y: posY,
            position_z: altPad, // Pad vertical origin reference
            gyro_x: 0.5 * Math.sin(t * 2),
            gyro_y: 0.5 * Math.cos(t * 2),
            gyro_z
        });
    }

    return list;
}

// -------------------------------------------------------------
// 1. Scenario: Clean Flight
// -------------------------------------------------------------
const cleanInputs = generateNominalSequence(120);
saveFixture('flight_clean', cleanInputs.map(createBinaryPacket));

// -------------------------------------------------------------
// 2. Scenario: Packet Loss (gaps in sequence)
// -------------------------------------------------------------
// Drops packets at boost (indices 15..25) and descent (indices 70..80)
const lossPackets: Buffer[] = [];
for (let i = 0; i < cleanInputs.length; i++) {
    if ((i >= 15 && i <= 22) || (i >= 70 && i <= 78)) {
        continue; // Dropped packet
    }
    lossPackets.push(createBinaryPacket(cleanInputs[i]));
}
saveFixture('flight_packet_loss', lossPackets);

// -------------------------------------------------------------
// 3. Scenario: Out-Of-Order Packets
// -------------------------------------------------------------
// Telemetry packets arrive transposed due to multi-path / queue jitter
const oooPackets: Buffer[] = cleanInputs.map(createBinaryPacket);
// Swap chunks
for (let i = 20; i < 28; i += 2) {
    const tmp = oooPackets[i];
    oooPackets[i] = oooPackets[i + 1];
    oooPackets[i + 1] = tmp;
}
saveFixture('flight_out_of_order', oooPackets);

// -------------------------------------------------------------
// 4. Scenario: Corrupted Bytes
// -------------------------------------------------------------
// Valid packets interspersed with garbage bytes, partial fragments, offset slices
const corruptedBuffers: Buffer[] = [];
for (let i = 0; i < 40; i++) {
    const pkt = createBinaryPacket(cleanInputs[i]);
    if (i === 5) {
        // Truncated packet (only 30 bytes instead of 86)
        corruptedBuffers.push(pkt.subarray(0, 30));
    } else if (i === 12) {
        // Random garbage noise bytes injected between frames
        const garbage = Buffer.from([0xDE, 0xAD, 0xBE, 0xEF, 0xAA, 0x55, 0xFF, 0x00]);
        corruptedBuffers.push(garbage);
        corruptedBuffers.push(pkt);
    } else if (i === 20) {
        // Single bit-flip corruption in the middle of a packet
        const corruptedPkt = Buffer.from(pkt);
        corruptedPkt[10] ^= 0xFF;
        corruptedBuffers.push(corruptedPkt);
    } else {
        corruptedBuffers.push(pkt);
    }
}
const corruptedCombined = Buffer.concat(corruptedBuffers);
fs.writeFileSync(path.join(fixturesDir, 'flight_corrupted_bytes.bin'), corruptedCombined);
console.log(`Saved fixture: flight_corrupted_bytes.bin (${corruptedCombined.length} bytes)`);

// -------------------------------------------------------------
// 5. Scenario: Stuck Sensor Values
// -------------------------------------------------------------
// Sensors stick / freeze mid flight while clock continues
const stuckInputs = cleanInputs.map((p, idx) => {
    const copy = { ...p };
    if (idx >= 30) {
        // Pressure and gyro stick to frozen values
        copy.pressure = 85200.0;
        copy.gyro_x = 15.2;
        copy.gyro_y = -3.4;
        copy.gyro_z = 45.0;
    }
    return copy;
});
saveFixture('flight_stuck_sensors', stuckInputs.map(createBinaryPacket));

// -------------------------------------------------------------
// 6. Scenario: Extreme Acceleration & Supersonic Dynamics
// -------------------------------------------------------------
const extremeInputs: PacketInput[] = [];
for (let i = 0; i < 60; i++) {
    const t = i * 0.2;
    extremeInputs.push({
        timestamp: Math.round(t * 1000),
        bitmask: 0xFF,
        pressure: 35000.0,
        temperature: -15.0,
        imu_accel_x: 25.0,
        imu_accel_y: -18.0,
        imu_accel_z: 490.5, // 50 G peak thrust
        accel_x: 25.0,
        accel_y: -18.0,
        accel_z: 490.5,
        computed_altitude: 5000.0 + (i * 120.0),
        gps_lat: 133451030 + (i * 200),
        gps_lon: 747946280 + (i * 400),
        gps_fix: 14,
        vel_x: 150.0,
        vel_y: 200.0,
        vel_z: 680.0, // Mach 2 supersonic vertical ascent
        position_x: i * 30.0,
        position_y: i * 40.0,
        position_z: 5000.0 + (i * 120.0),
        gyro_x: 360.0,
        gyro_y: -180.0,
        gyro_z: 1440.0 // 4 revolutions per second roll
    });
}
saveFixture('flight_extreme_dynamics', extremeInputs.map(createBinaryPacket));

// -------------------------------------------------------------
// 7. Scenario: Pad Idle Before Launch
// -------------------------------------------------------------
// 100 packets stationary on the launch pad (20 seconds)
const padIdleInputs: PacketInput[] = [];
for (let i = 0; i < 100; i++) {
    const t = i * 0.2;
    padIdleInputs.push({
        timestamp: Math.round(t * 1000),
        bitmask: 0b00000011, // Sensors powered, idle
        pressure: 101325.0 + (Math.sin(i) * 5.0),
        temperature: 29.5,
        imu_accel_x: (Math.sin(i * 0.5) * 0.02),
        imu_accel_y: (Math.cos(i * 0.5) * 0.02),
        imu_accel_z: 9.81 + (Math.sin(i) * 0.05),
        accel_x: 0.0,
        accel_y: 0.0,
        accel_z: 9.81,
        computed_altitude: 60.0, // Pad MSL
        gps_lat: 133451030,
        gps_lon: 747946280,
        gps_fix: 11,
        vel_x: 0.0,
        vel_y: 0.0,
        vel_z: 0.0,
        position_x: 0.0,
        position_y: 0.0,
        position_z: 0.0,
        gyro_x: 0.01,
        gyro_y: -0.01,
        gyro_z: 0.0
    });
}
saveFixture('flight_pad_idle', padIdleInputs.map(createBinaryPacket));

// -------------------------------------------------------------
// 8. Scenario: Post Landing
// -------------------------------------------------------------
// 100 packets after recovery touchdown on the ground
const postLandingInputs: PacketInput[] = [];
for (let i = 0; i < 100; i++) {
    const t = (120 + i) * 0.2;
    postLandingInputs.push({
        timestamp: Math.round(t * 1000),
        bitmask: 0b00111111, // Flight landed status flag
        pressure: 101310.0 + (Math.sin(i) * 3.0),
        temperature: 31.0,
        imu_accel_x: 0.0,
        imu_accel_y: 9.81, // Rocket lying on its side
        imu_accel_z: 0.0,
        accel_x: 0.0,
        accel_y: 9.81,
        accel_z: 0.0,
        computed_altitude: 62.0, // Landed field MSL elevation
        gps_lat: 133510000,
        gps_lon: 748050000,
        gps_fix: 10,
        vel_x: 0.0,
        vel_y: 0.0,
        vel_z: 0.0,
        position_x: 650.0,
        position_y: 1150.0,
        position_z: 2.0, // Slightly higher elevation than pad
        gyro_x: 0.0,
        gyro_y: 0.0,
        gyro_z: 0.0
    });
}
saveFixture('flight_post_landing', postLandingInputs.map(createBinaryPacket));

console.log("All Stage 0 fixtures generated successfully.");
