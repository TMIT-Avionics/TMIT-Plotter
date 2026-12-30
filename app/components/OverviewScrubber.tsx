"use client";
import React, { useRef, useCallback, useMemo } from 'react';
import { Play, Pause, Database, HardDrive, Zap } from 'lucide-react';
import { DownsampledRange } from '../sources/DatabaseSource';

interface OverviewScrubberProps {
    currentTime: number;
    duration: number;
    startTime?: number;
    overviewData: DownsampledRange | null;
    onSeek: (time: number) => void;
    isDatabaseMode: boolean;
    isPlaying: boolean;
    onTogglePlay: () => void;
    playbackSpeed: number;
    onSpeedChange: (speed: number) => void;
    isDark?: boolean;
}

export default function OverviewScrubber({
    currentTime,
    duration,
    startTime = 0,
    overviewData,
    onSeek,
    isDatabaseMode,
    isPlaying,
    onTogglePlay,
    playbackSpeed,
    onSpeedChange,
    isDark = false,
}: OverviewScrubberProps) {
    const trackRef = useRef<HTMLDivElement>(null);

    const totalSpan = Math.max(0.1, duration - startTime);
    const progressPercent = Math.min(100, Math.max(0, ((currentTime - startTime) / totalSpan) * 100));

    const handleSeekFromEvent = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
        if (!trackRef.current) return;
        const rect = trackRef.current.getBoundingClientRect();
        const clickX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
        const fraction = clickX / rect.width;
        const targetTime = startTime + fraction * totalSpan;
        onSeek(targetTime);
    }, [startTime, totalSpan, onSeek]);

    // Build SVG sparkline path from overview downsampled altitude (memoized)
    const { sparklinePath, sparklineArea } = useMemo(() => {
        if (!overviewData || overviewData.columns.length < 2 || overviewData.columns[0].length <= 1) {
            return { sparklinePath: '', sparklineArea: '' };
        }
        const times = overviewData.columns[0];
        const alts = overviewData.columns[1];
        let minAlt = Infinity;
        let maxAlt = -Infinity;
        for (let i = 0; i < alts.length; i++) {
            if (alts[i] < minAlt) minAlt = alts[i];
            if (alts[i] > maxAlt) maxAlt = alts[i];
        }
        const altRange = Math.max(1, maxAlt - minAlt);
        const width = 1000;
        const height = 40;

        const points: [number, number][] = [];
        for (let i = 0; i < times.length; i++) {
            const x = ((times[i] - startTime) / totalSpan) * width;
            const y = height - ((alts[i] - minAlt) / altRange) * (height - 6) - 3;
            points.push([Math.max(0, Math.min(width, x)), y]);
        }

        if (points.length === 0) return { sparklinePath: '', sparklineArea: '' };

        const path = `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)} ` +
            points.slice(1).map(p => `L ${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
        const area = `${path} L ${points[points.length - 1][0].toFixed(1)} ${height} L ${points[0][0].toFixed(1)} ${height} Z`;
        return { sparklinePath: path, sparklineArea: area };
    }, [overviewData, startTime, totalSpan]);

    return (
        <div className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 shadow-sm flex flex-col gap-2 shrink-0">
            {/* Top Bar: Playback Controls & Mode Badges */}
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                    <button
                        onClick={onTogglePlay}
                        className="flex items-center justify-center w-8 h-8 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold transition-all shadow-sm"
                        title={isPlaying ? 'Pause' : 'Play'}
                    >
                        {isPlaying ? <Pause size={14} /> : <Play size={14} className="ml-0.5" />}
                    </button>

                    <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 rounded-lg p-0.5">
                        {[0.25, 0.5, 1, 2, 4, 8].map((s) => (
                            <button
                                key={s}
                                onClick={() => onSpeedChange(s)}
                                className={`px-2 py-1 text-[10px] font-bold rounded transition-colors ${
                                    playbackSpeed === s
                                        ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-blue-400 shadow-xs'
                                        : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
                                }`}
                            >
                                {s}x
                            </button>
                        ))}
                    </div>

                    <div className="font-mono text-xs font-semibold text-slate-700 dark:text-slate-300">
                        <span>{(Number.isFinite(currentTime) ? currentTime : 0).toFixed(1)}s</span>
                        <span className="text-slate-400 mx-1">/</span>
                        <span className="text-slate-400">{(Number.isFinite(duration) ? duration : 0).toFixed(1)}s</span>
                    </div>
                </div>

                <div className="flex items-center gap-2">
                    {isDatabaseMode ? (
                        <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
                            <span className="relative flex h-2 w-2">
                                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                            </span>
                            <Database size={12} />
                            <span>SQLite Monolithic DB (Bounded 2k Window)</span>
                        </div>
                    ) : (
                        <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-800">
                            <HardDrive size={12} />
                            <span>Legacy CSV Fallback</span>
                        </div>
                    )}
                </div>
            </div>

            {/* Interactive Timeline & Downsampled Overview Sparkline */}
            <div
                ref={trackRef}
                onClick={handleSeekFromEvent}
                className="relative w-full h-12 bg-slate-100 dark:bg-slate-800/80 rounded-lg cursor-pointer overflow-hidden group select-none border border-slate-200/60 dark:border-slate-700/60"
            >
                {/* SVG Downsampled Altitude Profile */}
                {sparklinePath && (
                    <svg viewBox="0 0 1000 40" preserveAspectRatio="none" className="absolute inset-0 w-full h-full pointer-events-none">
                        <path d={sparklineArea} fill={isDark ? 'rgba(59, 130, 246, 0.15)' : 'rgba(59, 130, 246, 0.12)'} />
                        <path d={sparklinePath} fill="none" stroke={isDark ? '#60a5fa' : '#3b82f6'} strokeWidth="1.5" opacity="0.6" />
                    </svg>
                )}

                {/* Progress Fill */}
                <div
                    className="absolute top-0 bottom-0 left-0 bg-blue-500/20 dark:bg-blue-500/25 pointer-events-none border-r-2 border-blue-600 dark:border-blue-400 transition-all duration-75"
                    style={{ width: `${progressPercent}%` }}
                />

                {/* Playhead Marker */}
                <div
                    className="absolute top-0 bottom-0 pointer-events-none flex items-center justify-center"
                    style={{ left: `${progressPercent}%`, transform: 'translateX(-50%)' }}
                >
                    <div className="w-3.5 h-7 bg-blue-600 dark:bg-blue-500 rounded-sm shadow-md flex items-center justify-center">
                        <div className="w-0.5 h-3 bg-white rounded-full opacity-80" />
                    </div>
                </div>

                {/* Time indicators */}
                <div className="absolute bottom-1 left-2 text-[10px] font-mono text-slate-400 pointer-events-none">
                    {startTime.toFixed(1)}s
                </div>
                <div className="absolute bottom-1 right-2 text-[10px] font-mono text-slate-400 pointer-events-none">
                    {duration.toFixed(1)}s
                </div>
            </div>
        </div>
    );
}
