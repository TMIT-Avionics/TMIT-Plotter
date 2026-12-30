"use client";
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { ChevronDown, ChevronUp, MapPin, Layers } from 'lucide-react';
import ViewAGpsMap from './ViewA_GpsMap';
import ViewBOnboardMap from './ViewB_OnboardMap';
import { TelemetrySource, TrackedState } from '../../../sources/TelemetrySource';
import { FlightDataPoint } from '../../../hooks/useFlightData';

interface FlightMapContainerProps {
    source: TelemetrySource;
    currentPacket: FlightDataPoint | null;
    trajectory: [number, number, number][];
    isDark?: boolean;
    sharedHoverTime?: number | null;
    onSharedHoverTime?: (time: number | null) => void;
}

export default function FlightMapContainer({
    source,
    currentPacket,
    trajectory,
    isDark = false,
    sharedHoverTime: externalHoverTime,
    onSharedHoverTime,
}: FlightMapContainerProps) {
    // ─── ACTIVE VIEW: 0 = VIEW A (GPS), 1 = VIEW B (ONBOARD) ───
    const [activeViewIndex, setActiveViewIndex] = useState<0 | 1>(0);

    // ─── CAMERA RETENTION FOR BOTH VIEWS ───
    const [viewStateA, setViewStateA] = useState<any>({
        longitude: 74.794628,
        latitude: 13.345103,
        zoom: 17,
        pitch: 60,
        bearing: 0,
    });

    const [viewStateB, setViewStateB] = useState<any>({
        target: [0, 0, 50],
        rotationX: 30,
        rotationOrbit: -30,
        zoom: 0.6,
        minZoom: -5,
        maxZoom: 10,
    });

    // ─── FREE CAM / CAM LOCKED TOGGLES ───
    const [followModeA, setFollowModeA] = useState(true);
    const [followModeB, setFollowModeB] = useState(true);

    // ─── SHARED CURSOR ───
    const [internalHoverTime, setInternalHoverTime] = useState<number | null>(null);
    const activeHoverTime = externalHoverTime !== undefined ? externalHoverTime : internalHoverTime;
    const handleHoverTimeChange = useCallback((time: number | null) => {
        setInternalHoverTime(time);
        if (onSharedHoverTime) onSharedHoverTime(time);
    }, [onSharedHoverTime]);

    // ─── LIVE TRACKED STATES FROM SOURCE (UPDATED AT PACKET RATE, NOT 60Hz rAF) ───
    const [latestTracked, setLatestTracked] = useState<TrackedState | null>(() => {
        return source.latestTrackedState ? source.latestTrackedState() : null;
    });
    const [trackedTrajectory, setTrackedTrajectory] = useState<TrackedState[]>(() => {
        return source.getTrackedTrajectory ? source.getTrackedTrajectory() : [];
    });

    useEffect(() => {
        if (!source.onTrackedState) return;
        const unsub = source.onTrackedState((state) => {
            setLatestTracked(state);
            if (source.getTrackedTrajectory) {
                // Update trajectory reference only on incoming packets (5-10 Hz)
                setTrackedTrajectory(source.getTrackedTrajectory().slice());
            }
        });
        return () => unsub();
    }, [source]);

    // Clear trajectory if session was reset
    useEffect(() => {
        if (source.status.packetsReceived === 0) {
            setLatestTracked(null);
            setTrackedTrajectory([]);
        }
    }, [source.status.packetsReceived]);

    // ─── PAD GPS REFERENCE (AVERAGED OR FIRST FIX) ───
    const padGpsRef = useRef<{ lat: number; lon: number; alt: number }>({
        lat: 13.345103,
        lon: 74.794628,
        alt: 0,
    });

    useEffect(() => {
        if (currentPacket && Math.abs(currentPacket.lat) > 0.01 && Math.abs(currentPacket.lon) > 0.01) {
            // If pad coordinates haven't been calibrated yet, set to initial valid fix
            if (padGpsRef.current.lat === 13.345103 && padGpsRef.current.lon === 74.794628) {
                padGpsRef.current = {
                    lat: currentPacket.lat,
                    lon: currentPacket.lon,
                    alt: currentPacket.computed_altitude ?? currentPacket.altitude ?? 0,
                };
            }
        }
    }, [currentPacket]);

    // ─── LINK STALL DETECTION (> 1.0s) ───
    const [isStalled, setIsStalled] = useState(false);
    const [stalledSeconds, setStalledSeconds] = useState(0);

    useEffect(() => {
        const interval = setInterval(() => {
            const lastPkt = source.status.lastPacketTime;
            if (lastPkt) {
                const elapsed = (performance.now() - lastPkt) / 1000;
                if (elapsed > 1.0) {
                    setIsStalled(true);
                    setStalledSeconds(elapsed);
                } else {
                    setIsStalled(false);
                    setStalledSeconds(0);
                }
            }
        }, 200);
        return () => clearInterval(interval);
    }, [source]);

    // ─── KEYBOARD NAVIGATION (LEFT/RIGHT ARROWS) ───
    const containerRef = useRef<HTMLDivElement>(null);
    const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'ArrowLeft') {
            setActiveViewIndex(0);
        } else if (e.key === 'ArrowRight') {
            setActiveViewIndex(1);
        }
    }, []);

    const viewTitles = [
        {
            title: 'VIEW A: GEOGRAPHIC GPS',
            subtitle: 'Raw GPS fixes • Independent MSL track • Launch site',
        },
        {
            title: 'VIEW B: ONBOARD SOLUTION',
            subtitle: 'Local ENU frame • Georeferenced ground • 60 FPS extrapolation',
        },
    ];

    return (
        <div
            ref={containerRef}
            tabIndex={0}
            onKeyDown={handleKeyDown}
            className="w-full h-full relative flex flex-col overflow-hidden outline-none select-none bg-slate-100 dark:bg-slate-900"
        >
            {/* ─── CENTERED TOP BAR PAGER (STYLED LIKE PAGE 1/2 PAGER) ─── */}
            <div className="absolute top-6 left-1/2 transform -translate-x-1/2 z-30 pointer-events-auto flex items-center gap-2 px-3 py-1.5 rounded-2xl bg-white/90 dark:bg-black/70 backdrop-blur-xl border border-slate-200 dark:border-white/10 shadow-2xl transition-all">
                {/* PREV / LEFT ARROW */}
                <button
                    onClick={() => setActiveViewIndex(0)}
                    disabled={activeViewIndex === 0}
                    className="p-1 px-2 rounded-lg border border-slate-300 dark:border-slate-700 disabled:opacity-30 enabled:hover:bg-slate-200 dark:enabled:hover:bg-slate-800 transition-colors"
                    title="View A (Left Arrow)"
                >
                    <ChevronDown className="rotate-90 text-slate-700 dark:text-slate-300" size={12} />
                </button>

                {/* VIEW NAME & SUBTITLE */}
                <div className="flex flex-col items-center justify-center min-w-[210px] text-center px-2 cursor-pointer" onClick={() => setActiveViewIndex(v => v === 0 ? 1 : 0)}>
                    <span className="text-[10px] font-black tracking-widest text-slate-800 dark:text-white uppercase flex items-center gap-1.5">
                        <Layers size={11} className="text-blue-500" />
                        {viewTitles[activeViewIndex].title}
                    </span>
                    <span className="text-[8px] font-bold tracking-wider text-slate-500 dark:text-slate-400">
                        {viewTitles[activeViewIndex].subtitle}
                    </span>
                </div>

                {/* TWO POSITION DOTS */}
                <div className="flex items-center gap-1.5 px-1">
                    <button
                        onClick={() => setActiveViewIndex(0)}
                        className={`w-2 h-2 rounded-full transition-all ${
                            activeViewIndex === 0
                                ? 'bg-blue-600 scale-125 shadow-xs shadow-blue-500'
                                : 'bg-slate-400/50 hover:bg-slate-400'
                        }`}
                        title="View A: Geographic GPS"
                    />
                    <button
                        onClick={() => setActiveViewIndex(1)}
                        className={`w-2 h-2 rounded-full transition-all ${
                            activeViewIndex === 1
                                ? 'bg-blue-600 scale-125 shadow-xs shadow-blue-500'
                                : 'bg-slate-400/50 hover:bg-slate-400'
                        }`}
                        title="View B: Onboard Solution"
                    />
                </div>

                {/* NEXT / RIGHT ARROW */}
                <button
                    onClick={() => setActiveViewIndex(1)}
                    disabled={activeViewIndex === 1}
                    className="p-1 px-2 rounded-lg border border-slate-300 dark:border-slate-700 disabled:opacity-30 enabled:hover:bg-slate-200 dark:enabled:hover:bg-slate-800 transition-colors"
                    title="View B (Right Arrow)"
                >
                    <ChevronUp className="rotate-90 text-slate-700 dark:text-slate-300" size={12} />
                </button>
            </div>

            {/* ─── VIEW A (GEOGRAPHIC GPS MAP) ─── */}
            {activeViewIndex === 0 && (
                <div className="w-full h-full absolute inset-0 block z-10">
                    <ViewAGpsMap
                        currentPacket={currentPacket}
                        latestTracked={latestTracked}
                        trackedTrajectory={trackedTrajectory}
                        rawTrajectory={trajectory}
                        padGps={padGpsRef.current}
                        isDark={isDark}
                        isPaused={false}
                        followMode={followModeA}
                        onToggleFollowMode={() => setFollowModeA(m => !m)}
                        sharedHoverTime={activeHoverTime}
                        onHoverTimeChange={handleHoverTimeChange}
                        viewState={viewStateA}
                        onViewStateChange={setViewStateA}
                        isStalled={isStalled}
                        stalledSeconds={stalledSeconds}
                        gapCount={source.status.missedPackets}
                    />
                </div>
            )}

            {/* ─── VIEW B (ONBOARD-SOLUTION ORBIT MAP) ─── */}
            {activeViewIndex === 1 && (
                <div className="w-full h-full absolute inset-0 block z-10">
                    <ViewBOnboardMap
                        currentPacket={currentPacket}
                        latestTracked={latestTracked}
                        trackedTrajectory={trackedTrajectory}
                        padGps={padGpsRef.current}
                        isDark={isDark}
                        isPaused={false}
                        followMode={followModeB}
                        onToggleFollowMode={() => setFollowModeB(m => !m)}
                        sharedHoverTime={activeHoverTime}
                        onHoverTimeChange={handleHoverTimeChange}
                        viewState={viewStateB}
                        onViewStateChange={setViewStateB}
                        isStalled={isStalled}
                        stalledSeconds={stalledSeconds}
                        gapCount={source.status.missedPackets}
                    />
                </div>
            )}
        </div>
    );
}
