"use client";
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import DeckGL from '@deck.gl/react';
import { Map } from 'react-map-gl/maplibre';
import { PathLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import 'maplibre-gl/dist/maplibre-gl.css';
import { TrackedState } from '../../../sources/TelemetrySource';
import { FlightDataPoint } from '../../../hooks/useFlightData';
import WebGL3DRecovery from '../../../components/WebGL3DRecovery';
import { isWebGLContextError, releaseWebGLContext } from '../../../utils/webgl';

interface ViewAGpsMapProps {
    currentPacket: FlightDataPoint | null;
    latestTracked: TrackedState | null;
    trackedTrajectory: TrackedState[];
    rawTrajectory: [number, number, number][]; // [lat, lon, alt]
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

const getOfflineStyle = (region: string, isDark?: boolean) => {
    const themeFolder = isDark ? 'dark' : 'light';
    return {
        version: 8,
        sources: {
            'offline-raster': {
                type: 'raster',
                tiles: [`/tiles/${region}/${themeFolder}/{z}/{x}/{y}.png`],
                tileSize: 256,
            }
        },
        layers: [{
            id: 'offline-base',
            type: 'raster',
            source: 'offline-raster',
            minzoom: 0,
            maxzoom: 18
        }]
    };
};

export default function ViewAGpsMap({
    currentPacket,
    latestTracked,
    trackedTrajectory,
    rawTrajectory,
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
}: ViewAGpsMapProps) {
    const isLocalhost = typeof window !== 'undefined' && 
        (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

    const [mapMode, setMapMode] = useState<'online' | 'manipal' | 'spaceport'>('online');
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

    const isSpaceport = mapMode === 'spaceport';
    const latOffset = isSpaceport ? (32.9904 - 13.345103) : 0;
    const lonOffset = isSpaceport ? (-106.9750 - 74.794628) : 0;

    const clampLat = (v: number) => Math.max(-90, Math.min(90, v));
    const clampLon = (v: number) => Math.max(-180, Math.min(180, v));
    const isValidLat = (v: number) => !isNaN(v) && v >= -90 && v <= 90 && Math.abs(v) > 0.0001;
    const isValidLon = (v: number) => !isNaN(v) && v >= -180 && v <= 180 && Math.abs(v) > 0.0001;

    // Current position
    const rawLat = latestTracked?.gps_lat ?? (currentPacket?.lat || 0);
    const rawLon = latestTracked?.gps_lon ?? (currentPacket?.lon || 0);
    const safeLat = isValidLat(rawLat) ? rawLat : padGps.lat;
    const safeLon = isValidLon(rawLon) ? rawLon : padGps.lon;
    const currentAlt = Number(currentPacket?.computed_altitude ?? latestTracked?.position[2] ?? currentPacket?.altitude ?? 0);

    const displayLat = safeLat !== 0 ? safeLat + latOffset : padGps.lat;
    const displayLon = safeLon !== 0 ? safeLon + lonOffset : padGps.lon;

    // Follow mode camera centering
    useEffect(() => {
        if (followMode && !isPaused && isValidLat(displayLat) && isValidLon(displayLon)) {
            onViewStateChange((prev: any) => ({
                ...prev,
                latitude: clampLat(displayLat),
                longitude: clampLon(displayLon),
                zoom: currentAlt > 5000 ? 12 : 17,
                transitionDuration: 100,
            }));
        }
    }, [displayLat, displayLon, currentAlt, followMode, isPaused, onViewStateChange]);

    // Build raw fixes and segmented paths broken only across true fix loss (gps_fix === 0)
    const { fixPoints, pathSegments } = useMemo(() => {
        const points: {
            position: [number, number, number];
            gps_fix: number;
            time_s: number;
            color: [number, number, number, number];
        }[] = [];

        const segments: [number, number, number][][] = [];
        let currentSegment: [number, number, number][] = [];
        let lastPos: [number, number, number] | null = null;
        let lastTime: number | null = null;

        // Use trackedTrajectory if available with points, else fallback to rawTrajectory
        if (trackedTrajectory && trackedTrajectory.length > 0) {
            for (const item of trackedTrajectory) {
                const lat = item.gps_lat;
                const lon = item.gps_lon;
                if (!isValidLat(lat) || !isValidLon(lon)) continue;

                const alt = item.position[2] ?? 0;
                const fix = item.gps_fix ?? 3;
                const pos: [number, number, number] = [
                    clampLon(lon + lonOffset),
                    clampLat(lat + latOffset),
                    alt
                ];

                // Fix quality color:
                // >= 3: 3D lock (green)
                // 1 or 2: 2D lock (yellow/amber)
                // 0: No lock (red)
                let color: [number, number, number, number];
                if (fix >= 3) {
                    color = [34, 197, 94, 230]; // emerald-500
                } else if (fix >= 1) {
                    color = [234, 179, 8, 230]; // amber-500
                } else {
                    color = [239, 68, 68, 230]; // red-500
                }

                points.push({
                    position: pos,
                    gps_fix: fix,
                    time_s: item.time_s,
                    color
                });

                // Only break line if explicit loss of fix (fix === 0) or unphysical coordinate jump (>5000m)
                let isBreak = false;
                if (fix === 0) {
                    isBreak = true;
                } else if (lastPos) {
                    const dLon = (pos[0] - lastPos[0]) * 111320 * Math.cos((pos[1] * Math.PI) / 180);
                    const dLat = (pos[1] - lastPos[1]) * 111320;
                    const dDist = Math.sqrt(dLon * dLon + dLat * dLat);
                    const dt = lastTime !== null ? Math.abs(item.time_s - lastTime) : 0;
                    if (dDist > 5000 || dt > 15.0) {
                        isBreak = true;
                    }
                }

                if (isBreak) {
                    if (currentSegment.length > 1) {
                        segments.push(currentSegment);
                    }
                    currentSegment = [pos];
                } else {
                    currentSegment.push(pos);
                }

                lastPos = pos;
                lastTime = item.time_s;
            }
        } else if (rawTrajectory && rawTrajectory.length > 0) {
            for (let i = 0; i < rawTrajectory.length; i++) {
                const p = rawTrajectory[i];
                let lat = p[0];
                let lon = p[1];
                if (Math.abs(lat) > 90) lat /= 1e7;
                if (Math.abs(lon) > 180) lon /= 1e7;
                if (!isValidLat(lat) || !isValidLon(lon)) continue;

                const alt = p[2] || 0;
                const pos: [number, number, number] = [
                    clampLon(lon + lonOffset),
                    clampLat(lat + latOffset),
                    alt
                ];

                points.push({
                    position: pos,
                    gps_fix: 3,
                    time_s: i,
                    color: [34, 197, 94, 230]
                });

                if (lastPos) {
                    const dLon = (pos[0] - lastPos[0]) * 111320 * Math.cos((pos[1] * Math.PI) / 180);
                    const dLat = (pos[1] - lastPos[1]) * 111320;
                    const dDist = Math.sqrt(dLon * dLon + dLat * dLat);
                    if (dDist > 5000) {
                        if (currentSegment.length > 1) segments.push(currentSegment);
                        currentSegment = [pos];
                    } else {
                        currentSegment.push(pos);
                    }
                } else {
                    currentSegment.push(pos);
                }
                lastPos = pos;
            }
        }

        if (currentSegment.length > 1) {
            segments.push(currentSegment);
        }

        // If current rocket marker is valid, ensure latest segment connects to rocket marker
        if (isValidLat(displayLat) && isValidLon(displayLon) && segments.length > 0) {
            const lastSeg = segments[segments.length - 1];
            if (lastSeg && lastSeg.length > 0) {
                const currentRocketPos: [number, number, number] = [
                    clampLon(displayLon),
                    clampLat(displayLat),
                    currentAlt
                ];
                const lastPt = lastSeg[lastSeg.length - 1];
                const dLon = (currentRocketPos[0] - lastPt[0]) * 111320 * Math.cos((displayLat * Math.PI) / 180);
                const dLat = (currentRocketPos[1] - lastPt[1]) * 111320;
                const dDist = Math.sqrt(dLon * dLon + dLat * dLat);
                if (dDist > 0.5 && dDist < 5000) {
                    lastSeg.push(currentRocketPos);
                }
            }
        }

        return { fixPoints: points, pathSegments: segments };
    }, [trackedTrajectory, rawTrajectory, lonOffset, latOffset, displayLat, displayLon, currentAlt]);

    // Isolate hover lookup so chart mouseover never rebuilds trajectory arrays
    const hoveredFix = useMemo(() => {
        if (sharedHoverTime === null || fixPoints.length === 0) return null;
        let closestDist = Infinity;
        let hovered: { position: [number, number, number]; time_s: number } | null = null;
        for (const pt of fixPoints) {
            const dist = Math.abs(pt.time_s - sharedHoverTime);
            if (dist < closestDist) {
                closestDist = dist;
                hovered = pt;
            }
        }
        return hovered;
    }, [fixPoints, sharedHoverTime]);

    // Pad launch site marker coordinates
    const padMarkerPos = useMemo<[number, number, number]>(() => [
        clampLon(padGps.lon + lonOffset),
        clampLat(padGps.lat + latOffset),
        padGps.alt
    ], [padGps.lon, padGps.lat, padGps.alt, lonOffset, latOffset]);

    const currentMapStyle = mapMode === 'online'
        ? (isDark 
            ? 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json' 
            : 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json')
        : getOfflineStyle(mapMode, isDark);

    // Deck.gl layers for View A
    const layers = useMemo(() => {
        if (isPaused) return [];

        const list: any[] = [];

        // 1. Launch site marker (Pad origin)
        list.push(
            new ScatterplotLayer({
                id: 'viewA-pad-outer',
                data: [{ position: padMarkerPos }],
                getPosition: (d: any) => d.position,
                getFillColor: [59, 130, 246, 60], // blue halo
                getLineColor: [59, 130, 246, 255],
                lineWidthMinPixels: 2,
                stroked: true,
                radiusUnits: 'meters',
                getRadius: 25,
            }),
            new ScatterplotLayer({
                id: 'viewA-pad-center',
                data: [{ position: padMarkerPos }],
                getPosition: (d: any) => d.position,
                getFillColor: [59, 130, 246, 255],
                radiusUnits: 'pixels',
                getRadius: 6,
            }),
            new TextLayer({
                id: 'viewA-pad-label',
                data: [{ position: padMarkerPos, text: 'LAUNCH PAD' }],
                getPosition: (d: any) => d.position,
                getText: (d: any) => d.text,
                getSize: 12,
                getColor: isDark ? [255, 255, 255, 220] : [15, 23, 42, 220],
                getTextAnchor: 'start',
                getAlignmentBaseline: 'center',
                pixelOffset: [12, -4],
                fontFamily: 'monospace',
                fontWeight: 700,
            })
        );

        // 2. Trajectory lines broken across fix loss
        if (pathSegments.length > 0) {
            list.push(
                new PathLayer({
                    id: 'viewA-trajectory-lines',
                    data: pathSegments.map((path, idx) => ({ path, idx })),
                    getPath: (d: any) => d.path,
                    getColor: [34, 197, 94, 230], // vivid emerald path
                    widthMinPixels: 4,
                    widthMaxPixels: 8,
                    capRounded: true,
                    jointRounded: true,
                })
            );
        }

        // 3. Raw fixes as points colored by gps_fix
        if (fixPoints.length > 0) {
            list.push(
                new ScatterplotLayer({
                    id: 'viewA-raw-fixes',
                    data: fixPoints,
                    getPosition: (d: any) => d.position,
                    getFillColor: (d: any) => d.color,
                    getLineColor: [255, 255, 255, 180],
                    lineWidthMinPixels: 1,
                    stroked: true,
                    radiusUnits: 'pixels',
                    getRadius: 4,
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

        // 4. Current rocket marker
        const currentRocketPos: [number, number, number] = [
            clampLon(displayLon),
            clampLat(displayLat),
            currentAlt
        ];

        list.push(
            new ScatterplotLayer({
                id: 'viewA-current-rocket-ring',
                data: [{ position: currentRocketPos }],
                getPosition: (d: any) => d.position,
                getFillColor: [249, 115, 22, 100], // orange glow
                getLineColor: [255, 255, 255, 255],
                lineWidthMinPixels: 2,
                stroked: true,
                radiusUnits: 'pixels',
                getRadius: 10,
            }),
            new ScatterplotLayer({
                id: 'viewA-current-rocket-core',
                data: [{ position: currentRocketPos }],
                getPosition: (d: any) => d.position,
                getFillColor: [249, 115, 22, 255], // solid orange
                radiusUnits: 'pixels',
                getRadius: 5,
            })
        );

        // 5. Shared cursor hover highlight
        if (hoveredFix) {
            list.push(
                new ScatterplotLayer({
                    id: 'viewA-hover-cursor',
                    data: [hoveredFix],
                    getPosition: (d: any) => d.position,
                    getFillColor: [255, 255, 255, 240],
                    getLineColor: [59, 130, 246, 255],
                    lineWidthMinPixels: 3,
                    stroked: true,
                    radiusUnits: 'pixels',
                    getRadius: 8,
                })
            );
        }

        return list;
    }, [isPaused, padMarkerPos, isDark, pathSegments, fixPoints, displayLon, displayLat, currentAlt, hoveredFix, onHoverTimeChange]);

    if (isPaused) {
        return null;
    }

    return (
        <div className="w-full h-full relative overflow-hidden select-none">
            {/* TOP CONTROLS & STATUS */}
            <div className="absolute top-3 right-3 z-20 flex items-center gap-2 pointer-events-auto">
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

                {/* OFFLINE/ONLINE MAP SELECTOR */}
                {isLocalhost && (
                    <select
                        value={mapMode}
                        onChange={(e) => setMapMode(e.target.value as any)}
                        className="px-2 py-1 rounded-lg text-[10px] font-bold uppercase border bg-white/80 dark:bg-slate-900/80 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 shadow-md backdrop-blur-md outline-none cursor-pointer"
                    >
                        <option value="online">ONLINE MAP</option>
                        <option value="manipal">OFFLINE: MANIPAL</option>
                        <option value="spaceport">OFFLINE: SPACEPORT</option>
                    </select>
                )}
            </div>

            {/* STALLED LINK / PACKET GAP BANNER */}
            {isStalled && (
                <div className="absolute top-12 left-4 z-20 px-3 py-1.5 rounded-xl bg-amber-500/90 text-slate-950 font-black text-[10px] tracking-wider uppercase shadow-lg border border-amber-300 flex items-center gap-2 animate-pulse">
                    <span>LINK STALLED ({stalledSeconds.toFixed(1)}s)</span>
                    <span className="opacity-75 font-normal">MARKER FROZEN</span>
                </div>
            )}

            {gapCount > 0 && !isStalled && (
                <div className="absolute top-12 left-4 z-20 px-2.5 py-1 rounded-lg bg-slate-900/80 text-amber-400 font-mono text-[9px] font-bold shadow-md border border-amber-500/30 flex items-center gap-1.5">
                    <span>GAPS DETECTED: {gapCount}</span>
                </div>
            )}

            {/* HUD READOUTS (LAT, LON, ALT, FIX) */}
            <div className="absolute bottom-3 left-3 z-20 flex flex-wrap items-center gap-2 pointer-events-none">
                <div className="px-2 py-1 rounded-lg bg-black/60 backdrop-blur-md border border-white/10 text-white font-mono text-[10px] flex items-center gap-2">
                    <span className="text-slate-400 font-bold">LAT:</span>
                    <span className="font-bold">{displayLat.toFixed(6)}°</span>
                </div>
                <div className="px-2 py-1 rounded-lg bg-black/60 backdrop-blur-md border border-white/10 text-white font-mono text-[10px] flex items-center gap-2">
                    <span className="text-slate-400 font-bold">LON:</span>
                    <span className="font-bold">{displayLon.toFixed(6)}°</span>
                </div>
                <div className="px-2 py-1 rounded-lg bg-black/60 backdrop-blur-md border border-white/10 text-white font-mono text-[10px] flex items-center gap-2">
                    <span className="text-slate-400 font-bold">ALT MSL:</span>
                    <span className="font-bold text-emerald-400">{currentAlt.toFixed(1)} m</span>
                </div>
                <div className="px-2 py-1 rounded-lg bg-black/60 backdrop-blur-md border border-white/10 text-white font-mono text-[10px] flex items-center gap-2">
                    <span className="text-slate-400 font-bold">FIX:</span>
                    <span className={`font-bold ${(latestTracked?.gps_fix ?? 3) >= 3 ? 'text-emerald-400' : (latestTracked?.gps_fix ?? 0) >= 1 ? 'text-amber-400' : 'text-red-400'}`}>
                        {(latestTracked?.gps_fix ?? 3) >= 3 ? '3D LOCK' : (latestTracked?.gps_fix ?? 0) >= 1 ? `2D LOCK (${latestTracked?.gps_fix})` : 'NO LOCK'}
                    </span>
                </div>
            </div>

            {/* STRICT 3D DECK.GL + MAPLIBRE CANVAS */}
            {webglError ? (
                <WebGL3DRecovery errorMessage={webglError} onRetry={handleRetryWebGL} />
            ) : (
                <DeckGL
                    key={retryKey}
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
                        console.warn('[DeckGL ViewA Warning]', msg);
                        if (isWebGLContextError(err)) {
                            releaseWebGLContext(glRef.current);
                            glRef.current = null;
                            setWebglError(msg);
                        }
                    }}
                >
                    <Map
                        key={mapMode + (isDark ? 'dark' : 'light')}
                        mapStyle={currentMapStyle as any}
                        workerUrl="/maplibre-gl-worker.mjs"
                        attributionControl={false}
                        onError={(e) => {
                            console.warn('[MapLibre ViewA Warning]', e?.error?.message || e);
                        }}
                    />
                </DeckGL>
            )}
        </div>
    );
}
