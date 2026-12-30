"use client";
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import DeckGL from '@deck.gl/react';
import { OrbitView } from '@deck.gl/core';
import { LineLayer, PathLayer, ScatterplotLayer, TextLayer, BitmapLayer } from '@deck.gl/layers';
import { TrackedState } from '../../../sources/TelemetrySource';
import { FlightDataPoint } from '../../../hooks/useFlightData';
import { Compass, Gauge, ArrowUpRight } from 'lucide-react';
import WebGL3DRecovery from '../../../components/WebGL3DRecovery';
import { isWebGLContextError, releaseWebGLContext } from '../../../utils/webgl';

interface ViewBOnboardMapProps {
    currentPacket: FlightDataPoint | null;
    latestTracked: TrackedState | null;
    trackedTrajectory: TrackedState[];
    padGps: { lat: number; lon: number; alt: number };
    isDark?: boolean;
    isPaused?: boolean;
    followMode: boolean;
    onToggleFollowMode: () => void;
    sharedHoverTime: number | null;
    onHoverTimeChange: (time: number | null) => void;
    viewState: any;
    onViewStateChange: React.Dispatch<React.SetStateAction<any>>;
    isStalled: boolean;
    stalledSeconds: number;
    gapCount: number;
}

// Convert WGS84 lat/lon to local ENU metres relative to pad GPS
function latLonToLocalEnu(lat: number, lon: number, padLat: number, padLon: number): [number, number] {
    const RE = 6378137.0; // Earth radius in metres
    const dLat = (lat - padLat) * (Math.PI / 180);
    const dLon = (lon - padLon) * (Math.PI / 180);
    const padLatRad = padLat * (Math.PI / 180);
    const eastM = dLon * RE * Math.cos(padLatRad);
    const northM = dLat * RE;
    return [eastM, northM];
}

// Convert local ENU metres back to lat/lon around pad GPS
function localEnuToLatLon(eastM: number, northM: number, padLat: number, padLon: number): [number, number] {
    const RE = 6378137.0;
    const padLatRad = padLat * (Math.PI / 180);
    const lat = padLat + (northM / RE) * (180 / Math.PI);
    const lon = padLon + (eastM / (RE * Math.cos(padLatRad))) * (180 / Math.PI);
    return [lat, lon];
}

// Speed color mapping
function getSpeedColor(speed: number): [number, number, number, number] {
    if (speed < 20) {
        return [56, 189, 248, 220]; // cyan-400
    } else if (speed < 100) {
        return [52, 211, 153, 220]; // emerald-400
    } else if (speed < 250) {
        return [251, 191, 36, 230]; // amber-400
    } else {
        return [248, 113, 113, 240]; // rose-400
    }
}

export default function ViewBOnboardMap({
    currentPacket,
    latestTracked,
    trackedTrajectory,
    padGps,
    isDark = false,
    isPaused = false,
    followMode,
    onToggleFollowMode,
    sharedHoverTime,
    onHoverTimeChange,
    viewState,
    onViewStateChange,
    isStalled,
    stalledSeconds,
    gapCount,
}: ViewBOnboardMapProps) {
    // ─── RENDER DELAY CONFIGURATION (0ms Extrapolated vs 200ms Interpolated) ───
    const [renderDelayMs, setRenderDelayMs] = useState<number>(200);
    const [webglError, setWebglError] = useState<string | null>(null);
    const [retryKey, setRetryKey] = useState(0);
    const glRef = useRef<unknown>(null);

    useEffect(() => {
        return () => {
            releaseWebGLContext(glRef.current);
            glRef.current = null;
        };
    }, [retryKey]);

    const handleRetryWebGL = useCallback(() => {
        releaseWebGLContext(glRef.current);
        glRef.current = null;
        setWebglError(null);
        setRetryKey(k => k + 1);
    }, []);

    const orbitView = useMemo(() => new OrbitView({ id: 'orbit', orbitAxis: 'Z', controller: true }), []);

    // ─── HEADING ALIGNMENT (Least-Squares vs Manual Override) ───
    const [isAutoAlignment, setIsAutoAlignment] = useState(true);
    const [manualHeadingDeg, setManualHeadingDeg] = useState(0);
    const [smoothedHeadingDeg, setSmoothedHeadingDeg] = useState(0);
    const [alignmentConfidence, setAlignmentConfidence] = useState(0);

    // Filtered heading smoothing ref
    const currentHeadingRef = useRef(0);

    // ─── EXTRAPOLATION / INTERPOLATION STATE BUFFER (60 FPS) ───
    const recentStatesRef = useRef<{
        pos: [number, number, number];
        vel: [number, number, number];
        time_s: number;
        arrivalMs: number;
    }[]>([]);

    const prevRenderPosRef = useRef<[number, number, number]>([0, 0, 0]);
    const offsetRef = useRef<[number, number, number]>([0, 0, 0]);
    const offsetStartTimeRef = useRef<number>(0);
    const animRocketPosRef = useRef<[number, number, number]>([0, 0, 0]);
    const animRocketVelRef = useRef<[number, number, number]>([0, 0, 0]);
    const lastAnimTimeRef = useRef<number>(0);
    const lastRenderTimeRef = useRef<number>(0);
    const [, forceUpdate] = useState(0);

    // ─── LEAST SQUARES HEADING ESTIMATION AGAINST GPS TRACK ───
    useEffect(() => {
        if (!trackedTrajectory || trackedTrajectory.length < 5) return;

        let Sxx = 0;
        let Sxy = 0;
        let Dob = 0;
        let Dgps = 0;
        let validPairs = 0;

        for (const pt of trackedTrajectory) {
            if ((pt.gps_fix ?? 3) >= 1 && pt.gps_lat !== 0 && pt.gps_lon !== 0) {
                const [gpsEast, gpsNorth] = latLonToLocalEnu(pt.gps_lat, pt.gps_lon, padGps.lat, padGps.lon);
                const obEast = pt.position[0];
                const obNorth = pt.position[1];

                // Check distance from pad to avoid stationary noise
                const distSq = obEast * obEast + obNorth * obNorth;
                if (distSq > 16.0) { // rocket has moved > 4m
                    Sxx += obEast * gpsEast + obNorth * gpsNorth;
                    Sxy += obEast * gpsNorth - obNorth * gpsEast;
                    Dob += distSq;
                    Dgps += gpsEast * gpsEast + gpsNorth * gpsNorth;
                    validPairs++;
                }
            }
        }

        if (validPairs >= 5 && Dob > 25.0 && Dgps > 25.0) {
            const headingRad = Math.atan2(Sxy, Sxx);
            const headingDeg = (headingRad * 180) / Math.PI;
            const norm = Math.sqrt(Dob * Dgps);
            const conf = Math.min(1.0, Math.sqrt(Sxx * Sxx + Sxy * Sxy) / (norm + 1e-6));

            setAlignmentConfidence(Math.round(conf * 100));

            if (isAutoAlignment) {
                // Gentle low-pass filter on heading (alpha = 0.05) to never jump ground under rocket
                currentHeadingRef.current += 0.05 * (headingDeg - currentHeadingRef.current);
                setSmoothedHeadingDeg(currentHeadingRef.current);
            }
        } else {
            setAlignmentConfidence(validPairs > 0 ? 45 : 0);
            if (isAutoAlignment && validPairs === 0) {
                // Default Stage 0 nominal frame (0 degrees)
                currentHeadingRef.current += 0.05 * (0 - currentHeadingRef.current);
                setSmoothedHeadingDeg(currentHeadingRef.current);
            }
        }
    }, [trackedTrajectory, padGps, isAutoAlignment]);

    // Update heading when manual override changes
    useEffect(() => {
        if (!isAutoAlignment) {
            currentHeadingRef.current = manualHeadingDeg;
            setSmoothedHeadingDeg(manualHeadingDeg);
        }
    }, [isAutoAlignment, manualHeadingDeg]);

    // ─── STATE BUFFER INGESTION & DISCONTINUITY OFFSET ───
    useEffect(() => {
        if (!latestTracked) return;
        const now = performance.now();
        const buf = recentStatesRef.current;

        // If we were already rendering an animated position, record the step discontinuity
        if (buf.length > 0) {
            offsetRef.current = [
                animRocketPosRef.current[0] - latestTracked.position[0],
                animRocketPosRef.current[1] - latestTracked.position[1],
                animRocketPosRef.current[2] - latestTracked.position[2],
            ];
            offsetStartTimeRef.current = now;
        }

        buf.push({
            pos: [...latestTracked.position],
            vel: [...latestTracked.velocity],
            time_s: latestTracked.time_s,
            arrivalMs: now,
        });
        if (buf.length > 20) buf.shift();
    }, [latestTracked]);

    // ─── 60 FPS RENDER LOOP: EXTRAPOLATION & INTERPOLATION ───
    useEffect(() => {
        if (isPaused) return;

        let animId: number;
        const renderLoop = (timeNow: number) => {
            const lastTime = lastAnimTimeRef.current || timeNow;
            const dtSec = Math.min(0.05, (timeNow - lastTime) / 1000);
            lastAnimTimeRef.current = timeNow;

            const buf = recentStatesRef.current;
            if (buf.length > 0 && !isStalled) {
                if (renderDelayMs === 200 && buf.length >= 2) {
                    // Interpolation mode: render at (timeNow - 200ms)
                    const targetArrival = timeNow - 200;
                    let p0 = buf[0];
                    let p1 = buf[buf.length - 1];

                    for (let i = 0; i < buf.length - 1; i++) {
                        if (buf[i].arrivalMs <= targetArrival && buf[i + 1].arrivalMs >= targetArrival) {
                            p0 = buf[i];
                            p1 = buf[i + 1];
                            break;
                        }
                    }

                    const span = Math.max(1, p1.arrivalMs - p0.arrivalMs);
                    const alpha = Math.max(0, Math.min(1, (targetArrival - p0.arrivalMs) / span));

                    animRocketPosRef.current = [
                        p0.pos[0] + alpha * (p1.pos[0] - p0.pos[0]),
                        p0.pos[1] + alpha * (p1.pos[1] - p0.pos[1]),
                        p0.pos[2] + alpha * (p1.pos[2] - p0.pos[2]),
                    ];
                    animRocketVelRef.current = [
                        p0.vel[0] + alpha * (p1.vel[0] - p0.vel[0]),
                        p0.vel[1] + alpha * (p1.vel[1] - p0.vel[1]),
                        p0.vel[2] + alpha * (p1.vel[2] - p0.vel[2]),
                    ];
                } else {
                    // Extrapolation mode (0ms delay, capped at 300ms = 1.5 packet periods)
                    const latest = buf[buf.length - 1];
                    const elapsedMs = Math.min(300, timeNow - latest.arrivalMs);
                    const dtExtrap = elapsedMs / 1000;

                    const rawExtrap: [number, number, number] = [
                        latest.pos[0] + latest.vel[0] * dtExtrap,
                        latest.pos[1] + latest.vel[1] * dtExtrap,
                        latest.pos[2] + latest.vel[2] * dtExtrap,
                    ];

                    // Linear offset decay over 200ms: Delta * (1 - t / 0.2)
                    const blendDurationMs = 200;
                    const offsetAlpha = Math.max(0, 1 - (timeNow - offsetStartTimeRef.current) / blendDurationMs);

                    animRocketPosRef.current = [
                        rawExtrap[0] + offsetRef.current[0] * offsetAlpha,
                        rawExtrap[1] + offsetRef.current[1] * offsetAlpha,
                        rawExtrap[2] + offsetRef.current[2] * offsetAlpha,
                    ];
                    animRocketVelRef.current = [...latest.vel];
                }
            } else if (latestTracked) {
                // Fallback / stalled freeze
                animRocketPosRef.current = [...latestTracked.position];
                animRocketVelRef.current = [...latestTracked.velocity];
            }

            const dx = animRocketPosRef.current[0] - prevRenderPosRef.current[0];
            const dy = animRocketPosRef.current[1] - prevRenderPosRef.current[1];
            const dz = animRocketPosRef.current[2] - prevRenderPosRef.current[2];
            const movedDistSq = dx * dx + dy * dy + dz * dz;

            // Only repaint when position changes significantly or while actively interpolating/extrapolating
            const latest = buf.length > 0 ? buf[buf.length - 1] : null;
            const activelyAnimating = Boolean(
                latest &&
                !isStalled &&
                ((renderDelayMs === 200 && buf.length >= 2 && timeNow - 200 <= latest.arrivalMs) ||
                 (renderDelayMs === 0 && (timeNow - latest.arrivalMs <= 320 || timeNow - offsetStartTimeRef.current <= 220)))
            );

            const timeSinceLastRender = timeNow - lastRenderTimeRef.current;
            if (movedDistSq > 0.0025 || (activelyAnimating && timeSinceLastRender >= 33)) {
                lastRenderTimeRef.current = timeNow;
                prevRenderPosRef.current = [...animRocketPosRef.current];
                forceUpdate(t => (t + 1) % 1000000);
            }
            animId = requestAnimationFrame(renderLoop);
        };

        animId = requestAnimationFrame(renderLoop);
        return () => cancelAnimationFrame(animId);
    }, [isPaused, isStalled, renderDelayMs, latestTracked]);

    // Current animated position & velocity
    const [currX, currY, currZ] = animRocketPosRef.current;
    const [currVx, currVy, currVz] = animRocketVelRef.current;
    const currSpeed = Math.sqrt(currVx * currVx + currVy * currVy + currVz * currVz);

    // Follow camera: target rocket position when followMode is active
    useEffect(() => {
        if (followMode && !isPaused) {
            onViewStateChange((prev: any) => ({
                ...prev,
                target: [currX, currY, currZ],
                transitionDuration: 50,
            }));
        }
    }, [currX, currY, currZ, followMode, isPaused, onViewStateChange]);

    // ─── GROUND-PLANE GRID & STAGE 0 AXIS DEFINITION ───
    const { gridLines, axisLines, axisLabels, gridEdgeLabels } = useMemo(() => {
        const lines: { from: [number, number, number]; to: [number, number, number]; color: [number, number, number, number] }[] = [];
        const gridSize = 1500; // ±1500 metres
        const step = 250;      // 250m grid lines

        const gridColor: [number, number, number, number] = isDark 
            ? [255, 255, 255, 30] 
            : [15, 23, 42, 25];

        for (let x = -gridSize; x <= gridSize; x += step) {
            lines.push({
                from: [x, -gridSize, 0],
                to: [x, gridSize, 0],
                color: x === 0 ? (isDark ? [255, 255, 255, 70] : [15, 23, 42, 60]) : gridColor
            });
        }
        for (let y = -gridSize; y <= gridSize; y += step) {
            lines.push({
                from: [-gridSize, y, 0],
                to: [gridSize, y, 0],
                color: y === 0 ? (isDark ? [255, 255, 255, 70] : [15, 23, 42, 60]) : gridColor
            });
        }

        // Stage 0 Axis Vectors from Launch Origin (0,0,0):
        // +X: East (Red)
        // +Y: North (Green)
        // +Z: Up (Blue)
        const axisLen = 150;
        const axes = [
            { from: [0, 0, 0] as [number, number, number], to: [axisLen, 0, 0] as [number, number, number], color: [239, 68, 68, 255] as [number, number, number, number] },
            { from: [0, 0, 0] as [number, number, number], to: [0, axisLen, 0] as [number, number, number], color: [34, 197, 94, 255] as [number, number, number, number] },
            { from: [0, 0, 0] as [number, number, number], to: [0, 0, axisLen] as [number, number, number], color: [59, 130, 246, 255] as [number, number, number, number] },
        ];

        const labels = [
            { position: [axisLen + 15, 0, 0], text: '+X (East)', color: [239, 68, 68, 255] },
            { position: [0, axisLen + 15, 0], text: '+Y (North)', color: [34, 197, 94, 255] },
            { position: [0, 0, axisLen + 15], text: '+Z (Up)', color: [59, 130, 246, 255] },
        ];

        // Lat/Lon labels on the grid edges
        const [latNorth, lonNorth] = localEnuToLatLon(0, gridSize, padGps.lat, padGps.lon);
        const [latSouth, lonSouth] = localEnuToLatLon(0, -gridSize, padGps.lat, padGps.lon);
        const [latEast, lonEast] = localEnuToLatLon(gridSize, 0, padGps.lat, padGps.lon);
        const [latWest, lonWest] = localEnuToLatLon(-gridSize, 0, padGps.lat, padGps.lon);

        const edgeLabels = [
            { position: [0, gridSize + 20, 0], text: `N ${latNorth.toFixed(4)}°` },
            { position: [0, -gridSize - 20, 0], text: `S ${latSouth.toFixed(4)}°` },
            { position: [gridSize + 20, 0, 0], text: `E ${lonEast.toFixed(4)}°` },
            { position: [-gridSize - 20, 0, 0], text: `W ${lonWest.toFixed(4)}°` },
        ];

        return { gridLines: lines, axisLines: axes, axisLabels: labels, gridEdgeLabels: edgeLabels };
    }, [isDark, padGps]);

    // ─── TRAJECTORY PATH COLORED BY SPEED ───
    const speedSegments = useMemo(() => {
        const segments: {
            path: [number, number, number][];
            color: [number, number, number, number];
            time_s: number;
        }[] = [];

        if (trackedTrajectory && trackedTrajectory.length > 1) {
            for (let i = 0; i < trackedTrajectory.length - 1; i++) {
                const s0 = trackedTrajectory[i];
                const s1 = trackedTrajectory[i + 1];
                const spd = Math.sqrt(
                    s1.velocity[0] * s1.velocity[0] +
                    s1.velocity[1] * s1.velocity[1] +
                    s1.velocity[2] * s1.velocity[2]
                );
                segments.push({
                    path: [s0.position, s1.position],
                    color: getSpeedColor(spd),
                    time_s: s1.time_s,
                });
            }
        }

        return segments;
    }, [trackedTrajectory]);

    const hoveredPoint = useMemo(() => {
        if (sharedHoverTime === null || trackedTrajectory.length === 0) return null;
        let closestDist = Infinity;
        let hovered: { position: [number, number, number]; time_s: number } | null = null;
        for (const pt of trackedTrajectory) {
            const dist = Math.abs(pt.time_s - sharedHoverTime);
            if (dist < closestDist) {
                closestDist = dist;
                hovered = { position: pt.position, time_s: pt.time_s };
            }
        }
        return hovered;
    }, [trackedTrajectory, sharedHoverTime]);

    // ─── VELOCITY ARROW VECTOR AT CURRENT POINT ───
    const velocityArrow = useMemo(() => {
        if (currSpeed < 0.5) return null;
        // Arrow length proportional to speed, clamped between 10m and 80m
        const arrowLen = Math.max(15, Math.min(80, currSpeed * 0.25));
        const dirX = currVx / currSpeed;
        const dirY = currVy / currSpeed;
        const dirZ = currVz / currSpeed;

        const tip: [number, number, number] = [
            currX + dirX * arrowLen,
            currY + dirY * arrowLen,
            currZ + dirZ * arrowLen,
        ];

        return {
            from: [currX, currY, currZ] as [number, number, number],
            to: tip,
            color: [249, 115, 22, 255] as [number, number, number, number],
        };
    }, [currX, currY, currZ, currVx, currVy, currVz, currSpeed]);

    // Ground tile image bounds rotated by smoothedHeadingDeg around pad GPS origin
    const rotatedTileBounds = useMemo(() => {
        const rotRad = (smoothedHeadingDeg * Math.PI) / 180;
        const cosR = Math.cos(rotRad);
        const sinR = Math.sin(rotRad);
        const halfSize = 1500;
        const rotCorner = (x: number, y: number): [number, number, number] => [
            x * cosR - y * sinR,
            x * sinR + y * cosR,
            -0.5,
        ];
        return [
            rotCorner(-halfSize, -halfSize),
            rotCorner(halfSize, -halfSize),
            rotCorner(halfSize, halfSize),
            rotCorner(-halfSize, halfSize),
        ] as [[number, number, number], [number, number, number], [number, number, number], [number, number, number]];
    }, [smoothedHeadingDeg]);

    const groundTileUrl = `/tiles/spaceport/${isDark ? 'dark' : 'light'}/14/3323/6599.png`;

    // ─── 3D ORIENTED ROCKET GEOMETRY (ALONG VELOCITY VECTOR) ───
    const rocket3D = useMemo(() => {
        let ux = currVx;
        let uy = currVy;
        let uz = currVz;
        const speed = Math.sqrt(ux * ux + uy * uy + uz * uz);
        if (speed > 0.5) {
            ux /= speed;
            uy /= speed;
            uz /= speed;
        } else {
            ux = 0;
            uy = 0;
            uz = 1; // upright on pad
        }

        const noseLen = 14;
        const tailLen = 7;
        const nosePos: [number, number, number] = [currX + ux * noseLen, currY + uy * noseLen, currZ + uz * noseLen];
        const tailPos: [number, number, number] = [currX - ux * tailLen, currY - uy * tailLen, currZ - uz * tailLen];

        // Fin cross normal vectors perpendicular to u
        let refX = 0, refY = 0, refZ = 1;
        if (Math.abs(uz) > 0.9) {
            refX = 1; refY = 0; refZ = 0;
        }
        let w1x = uy * refZ - uz * refY;
        let w1y = uz * refX - ux * refZ;
        let w1z = ux * refY - uy * refX;
        const w1Len = Math.sqrt(w1x * w1x + w1y * w1y + w1z * w1z) || 1;
        w1x /= w1Len; w1y /= w1Len; w1z /= w1Len;

        const w2x = uy * w1z - uz * w1y;
        const w2y = uz * w1x - ux * w1z;
        const w2z = ux * w1y - uy * w1x;

        const finSpan = 4;
        const fin1A: [number, number, number] = [tailPos[0] + w1x * finSpan, tailPos[1] + w1y * finSpan, tailPos[2] + w1z * finSpan];
        const fin1B: [number, number, number] = [tailPos[0] - w1x * finSpan, tailPos[1] - w1y * finSpan, tailPos[2] - w1z * finSpan];
        const fin2A: [number, number, number] = [tailPos[0] + w2x * finSpan, tailPos[1] + w2y * finSpan, tailPos[2] + w2z * finSpan];
        const fin2B: [number, number, number] = [tailPos[0] - w2x * finSpan, tailPos[1] - w2y * finSpan, tailPos[2] - w2z * finSpan];

        return {
            nosePos,
            tailPos,
            segments: [
                { from: tailPos, to: nosePos, color: [249, 115, 22, 255] as [number, number, number, number], width: 5 },
                { from: fin1A, to: fin1B, color: [255, 255, 255, 240] as [number, number, number, number], width: 3 },
                { from: fin2A, to: fin2B, color: [255, 255, 255, 240] as [number, number, number, number], width: 3 },
            ]
        };
    }, [currX, currY, currZ, currVx, currVy, currVz]);

    // ─── DECK.GL LAYERS FOR VIEW B ───
    const layers = useMemo(() => {
        if (isPaused) return [];

        const list: any[] = [];

        // 1. Georeferenced Ground Tile Image flat under the grid (with blank-grid fallback)
        list.push(
            new BitmapLayer({
                id: 'viewB-ground-tile',
                bounds: rotatedTileBounds,
                image: groundTileUrl,
                opacity: isDark ? 0.45 : 0.6,
                pickable: false,
            })
        );

        // 2. Ground-plane grid
        list.push(
            new LineLayer({
                id: 'viewB-ground-grid',
                data: gridLines,
                getSourcePosition: (d: any) => d.from,
                getTargetPosition: (d: any) => d.to,
                getColor: (d: any) => d.color,
                getWidth: 1,
                widthUnits: 'pixels',
            })
        );

        // 3. Stage 0 Launch Origin & Axes (+X East, +Y North, +Z Up)
        list.push(
            new ScatterplotLayer({
                id: 'viewB-launch-origin',
                data: [{ position: [0, 0, 0] }],
                getPosition: (d: any) => d.position,
                getFillColor: [59, 130, 246, 255],
                radiusUnits: 'pixels',
                getRadius: 5,
            }),
            new LineLayer({
                id: 'viewB-axes',
                data: axisLines,
                getSourcePosition: (d: any) => d.from,
                getTargetPosition: (d: any) => d.to,
                getColor: (d: any) => d.color,
                getWidth: 3,
                widthUnits: 'pixels',
            }),
            new TextLayer({
                id: 'viewB-axis-labels',
                data: axisLabels,
                getPosition: (d: any) => d.position,
                getText: (d: any) => d.text,
                getColor: (d: any) => d.color,
                getSize: 12,
                fontFamily: 'monospace',
                fontWeight: 700,
                getTextAnchor: 'start',
                getAlignmentBaseline: 'center',
            })
        );

        // 4. Lat/Lon Labels on Grid Edges
        list.push(
            new TextLayer({
                id: 'viewB-grid-edge-labels',
                data: gridEdgeLabels,
                getPosition: (d: any) => d.position,
                getText: (d: any) => d.text,
                characterSet: 'NSEW0123456789.-° ',
                getColor: isDark ? [255, 255, 255, 140] : [15, 23, 42, 140],
                getSize: 10,
                fontFamily: 'monospace',
                getTextAnchor: 'middle',
                getAlignmentBaseline: 'center',
            })
        );

        // 5. Speed-colored Trajectory Path
        if (speedSegments.length > 0) {
            list.push(
                new PathLayer({
                    id: 'viewB-speed-path',
                    data: speedSegments,
                    getPath: (d: any) => d.path,
                    getColor: (d: any) => d.color,
                    widthMinPixels: 3,
                    widthMaxPixels: 6,
                    pickable: true,
                    onHover: (info: any) => {
                        if (info && info.object) {
                            onHoverTimeChange(info.object.time_s);
                        } else {
                            onHoverTimeChange(null);
                        }
                    }
                })
            );
        }

        // 6. 3D Oriented Rocket Model
        list.push(
            new LineLayer({
                id: 'viewB-rocket-airframe',
                data: rocket3D.segments,
                getSourcePosition: (d: any) => d.from,
                getTargetPosition: (d: any) => d.to,
                getColor: (d: any) => d.color,
                getWidth: (d: any) => d.width,
                widthUnits: 'pixels',
            }),
            new ScatterplotLayer({
                id: 'viewB-rocket-nose',
                data: [{ position: rocket3D.nosePos }],
                getPosition: (d: any) => d.position,
                getFillColor: [239, 68, 68, 255], // red nose cone
                radiusUnits: 'pixels',
                getRadius: 5,
            }),
            new ScatterplotLayer({
                id: 'viewB-rocket-core',
                data: [{ position: [currX, currY, currZ] }],
                getPosition: (d: any) => d.position,
                getFillColor: [249, 115, 22, 255], // orange
                getLineColor: [255, 255, 255, 255],
                lineWidthMinPixels: 2,
                stroked: true,
                radiusUnits: 'pixels',
                getRadius: 6,
            })
        );

        // 7. Velocity Vector Arrow
        if (velocityArrow) {
            list.push(
                new LineLayer({
                    id: 'viewB-velocity-arrow',
                    data: [velocityArrow],
                    getSourcePosition: (d: any) => d.from,
                    getTargetPosition: (d: any) => d.to,
                    getColor: (d: any) => d.color,
                    getWidth: 3,
                    widthUnits: 'pixels',
                }),
                new ScatterplotLayer({
                    id: 'viewB-velocity-arrowhead',
                    data: [{ position: velocityArrow.to }],
                    getPosition: (d: any) => d.position,
                    getFillColor: [249, 115, 22, 255],
                    radiusUnits: 'pixels',
                    getRadius: 4,
                })
            );
        }

        // 8. Shared Cursor Highlight
        if (hoveredPoint) {
            list.push(
                new ScatterplotLayer({
                    id: 'viewB-hover-cursor',
                    data: [hoveredPoint],
                    getPosition: (d: any) => d.position,
                    getFillColor: [255, 255, 255, 240],
                    getLineColor: [59, 130, 246, 255],
                    lineWidthMinPixels: 3,
                    stroked: true,
                    radiusUnits: 'pixels',
                    getRadius: 9,
                })
            );
        }

        return list;
    }, [
        isPaused,
        gridLines,
        axisLines,
        axisLabels,
        gridEdgeLabels,
        speedSegments,
        currX,
        currY,
        currZ,
        velocityArrow,
        hoveredPoint,
        rocket3D,
        rotatedTileBounds,
        groundTileUrl,
        isDark,
        onHoverTimeChange,
    ]);

    if (isPaused) {
        return null;
    }

    return (
        <div className="w-full h-full relative overflow-hidden select-none">
            {/* TOP RIGHT CONTROLS */}
            <div className="absolute top-3 right-3 z-20 flex items-center gap-2 pointer-events-auto">
                {/* RENDER DELAY TOGGLE (200ms vs 0ms) */}
                <button
                    onClick={() => setRenderDelayMs(d => d === 200 ? 0 : 200)}
                    className="px-2.5 py-1 rounded-lg text-[10px] font-mono font-bold uppercase border bg-white/80 dark:bg-slate-900/80 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 shadow-md backdrop-blur-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                    title={renderDelayMs === 200 ? "Interpolated 200ms delay (smoothest)" : "Extrapolated 0ms delay (realtime)"}
                >
                    <span className="text-slate-400 mr-1">DELAY:</span>
                    <span className={renderDelayMs === 200 ? "text-emerald-500 font-bold" : "text-amber-500 font-bold"}>
                        {renderDelayMs === 200 ? "200ms (SMOOTH)" : "0ms (LOW-LAT)"}
                    </span>
                </button>

                {/* FREE CAM / CAM LOCKED TOGGLE */}
                <button
                    onClick={onToggleFollowMode}
                    className={`px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase border transition-all shadow-md backdrop-blur-md ${
                        followMode
                            ? 'bg-blue-600 border-blue-400 text-white shadow-blue-500/30'
                            : 'bg-white/80 dark:bg-slate-900/80 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                    }`}
                >
                    {followMode ? 'CAM LOCKED' : 'FREE CAM'}
                </button>
            </div>

            {/* TOP LEFT HEADING ALIGNMENT & NORTH ARROW BADGE */}
            <div className="absolute top-3 left-3 z-20 flex flex-col gap-1.5 pointer-events-auto">
                <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-black/60 backdrop-blur-md border border-white/10 text-white text-[10px] shadow-lg">
                    {/* NORTH COMPASS ARROW */}
                    <div 
                        className="w-5 h-5 flex items-center justify-center transition-transform"
                        style={{ transform: `rotate(${-smoothedHeadingDeg}deg)` }}
                        title={`True North direction: ${(-smoothedHeadingDeg).toFixed(1)}°`}
                    >
                        <Compass size={16} className="text-red-400" />
                    </div>

                    <div className="flex items-center gap-1.5">
                        <span className="text-slate-400 font-bold">ALIGN:</span>
                        <span className="font-mono font-bold text-blue-400">
                            {smoothedHeadingDeg >= 0 ? `+${smoothedHeadingDeg.toFixed(1)}°` : `${smoothedHeadingDeg.toFixed(1)}°`}
                        </span>
                        <span className="text-[9px] text-slate-400">
                            ({isAutoAlignment ? `AUTO ${alignmentConfidence}%` : 'MANUAL'})
                        </span>
                    </div>

                    {/* AUTO / MANUAL TOGGLE */}
                    <button
                        onClick={() => setIsAutoAlignment(a => !a)}
                        className="ml-1 px-1.5 py-0.5 rounded text-[8px] font-bold uppercase bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
                    >
                        {isAutoAlignment ? 'SET MANUAL' : 'AUTO'}
                    </button>
                </div>

                {/* MANUAL OVERRIDE SLIDER (WHEN IN MANUAL MODE) */}
                {!isAutoAlignment && (
                    <div className="px-3 py-1.5 rounded-xl bg-black/70 backdrop-blur-md border border-white/10 text-white flex items-center gap-2 text-[10px] shadow-lg">
                        <span className="text-slate-400 font-bold">OVERRIDE:</span>
                        <input
                            type="range"
                            min="-180"
                            max="180"
                            value={manualHeadingDeg}
                            onChange={(e) => setManualHeadingDeg(Number(e.target.value))}
                            className="w-24 h-1 bg-slate-700 rounded-lg appearance-none cursor-pointer"
                        />
                        <span className="font-mono w-10 text-right">{manualHeadingDeg}°</span>
                    </div>
                )}
            </div>

            {/* STALLED LINK BANNER */}
            {isStalled && (
                <div className="absolute top-14 left-3 z-20 px-3 py-1.5 rounded-xl bg-amber-500/90 text-slate-950 font-black text-[10px] tracking-wider uppercase shadow-lg border border-amber-300 flex items-center gap-2 animate-pulse">
                    <span>⚠️ LINK STALLED ({stalledSeconds.toFixed(1)}s)</span>
                    <span className="opacity-75 font-normal">MARKER FROZEN</span>
                </div>
            )}

            {/* BOTTOM HUD READOUTS: SPEED, VZ, ALT */}
            <div className="absolute bottom-3 left-3 z-20 flex flex-wrap items-center gap-2 pointer-events-none">
                <div className="px-2.5 py-1.5 rounded-xl bg-black/60 backdrop-blur-md border border-white/10 text-white font-mono text-[11px] flex items-center gap-2 shadow-lg">
                    <Gauge size={14} className="text-amber-400" />
                    <span className="text-slate-400 font-bold text-[9px]">SPEED:</span>
                    <span className="font-bold text-amber-400">{currSpeed.toFixed(1)} m/s</span>
                </div>

                <div className="px-2.5 py-1.5 rounded-xl bg-black/60 backdrop-blur-md border border-white/10 text-white font-mono text-[11px] flex items-center gap-2 shadow-lg">
                    <ArrowUpRight size={14} className="text-emerald-400" />
                    <span className="text-slate-400 font-bold text-[9px]">VZ:</span>
                    <span className={`font-bold ${currVz >= 0 ? 'text-emerald-400' : 'text-blue-400'}`}>
                        {currVz >= 0 ? `+${currVz.toFixed(1)}` : currVz.toFixed(1)} m/s
                    </span>
                </div>

                <div className="px-2.5 py-1.5 rounded-xl bg-black/60 backdrop-blur-md border border-white/10 text-white font-mono text-[11px] flex items-center gap-2 shadow-lg">
                    <span className="text-slate-400 font-bold text-[9px]">ALT AGL:</span>
                    <span className="font-bold text-blue-400">{currZ.toFixed(1)} m</span>
                </div>

                <div className="px-2 py-1 rounded-lg bg-black/60 backdrop-blur-md border border-white/10 text-white font-mono text-[9px] flex items-center gap-1.5">
                    <span className="text-slate-400 font-bold">POS ENU:</span>
                    <span>[{currX.toFixed(0)}, {currY.toFixed(0)}, {currZ.toFixed(0)}] m</span>
                </div>
            </div>

            {/* BOTTOM RIGHT SCALE BAR */}
            <div className="absolute bottom-3 right-3 z-20 pointer-events-none flex flex-col items-end gap-1">
                <div className="flex items-center gap-1 text-[9px] font-mono font-bold text-slate-400 bg-black/50 px-2 py-0.5 rounded backdrop-blur-sm">
                    <span className="w-12 h-1 bg-white/70 inline-block border-x border-white"></span>
                    <span>250 m</span>
                </div>
            </div>

            {/* STRICT 3D DECK.GL ORBITVIEW CANVAS */}
            {webglError ? (
                <WebGL3DRecovery errorMessage={webglError} onRetry={handleRetryWebGL} />
            ) : (
                <DeckGL
                    key={retryKey}
                    views={orbitView}
                    viewState={viewState}
                    deviceProps={{ powerPreference: 'default', failIfMajorPerformanceCaveat: false } as any}
                    onWebGLInitialized={(gl) => {
                        glRef.current = gl;
                    }}
                    onViewStateChange={({ viewState: newVs }) => {
                        onViewStateChange(newVs);
                        if (followMode) onToggleFollowMode();
                    }}
                    controller={true}
                    layers={layers}
                    onError={(err) => {
                        const msg = err?.message || String(err);
                        console.warn('[DeckGL ViewB Warning]', msg);
                        if (isWebGLContextError(err)) {
                            releaseWebGLContext(glRef.current);
                            glRef.current = null;
                            setWebglError(msg);
                        }
                    }}
                />
            )}
        </div>
    );
}
