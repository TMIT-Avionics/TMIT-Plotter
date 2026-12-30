"use client";
import { useState, useEffect, useMemo } from 'react'; 
import { Activity, Usb, StopCircle, Download, ChevronUp, ChevronDown, CheckCircle2, MapPin, Zap, X, Layout } from 'lucide-react';
import Header from '../../components/Header';
import TelemetryStrip from './TelemetryStrip';
import RocketStatus from '../../components/RocketStatus';
import ClientOnly from '../../components/ClientOnly';
import GraphGrid, { GraphConfig } from '../../components/GraphGrid'; 
import { useTelemetrySource } from '../../sources/SourceContext';
import { latencyMetrics } from '../../utils/latencyProbe';
import { useFlightSimulation } from '../../hooks/useFlightSimulation';
import FlightMapContainer from './components/FlightMapContainer';
import { SIM_EXTRA_PARAMS, buildConsoleGraphs, PACKET_PRESETS, LAYOUT_PRESETS, DetachedItem } from './flightConstants';
import FlightConfigModal, { SequenceItem } from './components/FlightConfigModal';
import { TelemetryParam, CardDef, CARD_DEFS, SoloCard, MultiCard } from './TelemetryStrip';
import {
    useFlightWorkspaceLayout,
    WORKSPACE_ACTIVE_TOP,
    WORKSPACE_DEFAULT_MAP_LEFT,
    WORKSPACE_IDLE_TOP,
} from '../../hooks/useFlightWorkspaceLayout';

export type { DetachedItem };



interface Props {
    isDark: boolean;
    toggleTheme: () => void;
    activeTab: string;
    onTabChange: (tab: string) => void;
}

export default function FlightMode({ isDark, toggleTheme, activeTab, onTabChange }: Props) {
    const { source, sourceType, setSourceType, status, legacySource, daemonSource } = useTelemetrySource();
    const isConnected = status.state === 'CONNECTED';

    // Track logs from legacySource
    const [serialLogs, setSerialLogs] = useState<string[]>(legacySource.logs);
    useEffect(() => {
        return legacySource.onLogs((l) => setSerialLogs([...l]));
    }, [legacySource]);

    // Fast rAF render sync
    const [, setRenderTick] = useState(0);
    useEffect(() => {
        const unsub = source.onRender(() => {
            setRenderTick(t => (t + 1) % 1000000);
        });
        return () => unsub();
    }, [source]);

    // Simulation hook feeding legacySource
    const { isSimulating, startSimulation, stopSimulation } = useFlightSimulation(legacySource.addData.bind(legacySource));

    const plotData = source.getAlignedData();
    const trajectory = source.getTrajectory();
    const currentPacket = source.latest();

    const resetData = () => source.reset();
    const downloadLog = (activeTypes?: string[]) => source.downloadLog(activeTypes);
    const sendCommand = (cmd: string) => legacySource.sendCommand(cmd);
    const clearLogs = () => legacySource.clearLogs();
    const logs = serialLogs;
    
    const [mapResetKey, setMapResetKey] = useState(0);
    const [showInfo, setShowInfo] = useState(false);
    const [showLatencyModal, setShowLatencyModal] = useState(false);
    const [graphPage, setGraphPage] = useState(0);
    const [sharedHoverTime, setSharedHoverTime] = useState<number | null>(null);


    const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
    const [isConsoleExpanded, setIsConsoleExpanded] = useState(false);
    const [lockedSequence, setLockedSequence] = useState<SequenceItem[]>([]);
    const isActive = isConnected || isSimulating;
    const hasData = plotData && plotData[0] && plotData[0].length > 0;
    const isViewingData = isActive || hasData;

    const bitmaskStr = useMemo(() => {
        if (currentPacket?.bitmask === undefined) return null;
        return String(currentPacket.bitmask).padStart(4, '0');
    }, [currentPacket?.bitmask]);

    // Derive active parameter types from locked sequence or daemon defaults
    const activeParamTypes = useMemo(() => {
        if (sourceType === 'daemon') {
            return [
                'ALTITUDE', 'VELOCITY', 'ACCEL_Z',
                'GYRO_X', 'GYRO_Y', 'GYRO_Z',
                'PRESSURE', 'TEMPERATURE',
                'GPS_ALT', 'ACCEL_X', 'ACCEL_Y',
                'GPS_LAT', 'GPS_LON',
                'IMU_ACCEL_X', 'IMU_ACCEL_Y', 'IMU_ACCEL_Z',
                'COMPUTED_ALT'
            ];
        }
        const types = lockedSequence
            .map(s => String(s.type))
            .filter(t => t && t !== 'IGNORE' && t !== '');
            
        if (types.includes('PRESSURE') && !types.includes('COMPUTED_ALT')) {
            types.push('COMPUTED_ALT');
        }
        return types;
    }, [lockedSequence, sourceType]);

    // Workspace Window & Panel Layout Management
    const {
        detachedItems,
        setDetachedItems,
        isMapManual,
        setIsMapManual,
        mapGeometry,
        setMapGeometry,
        resizingNode,
        setResizingNode,
        setDraggingNode,
        resetLayout,
        applyPreset,
        handleWorkspacePointerMove,
        clearPointerInteractions,
        handleWorkspaceDrop,
    } = useFlightWorkspaceLayout(isActive, isViewingData, activeParamTypes.length);

    // Build console graphs dynamically from active params
    const consoleGraphs = useMemo(() => {
        if (activeParamTypes.length === 0) return [];
        return buildConsoleGraphs(activeParamTypes);
    }, [activeParamTypes]);

    // Filter out detached graphs from the right-hand panel
    const attachedGraphs = useMemo(() => {
        const detachedIds = new Set(detachedItems.filter(i => i.type === 'graph').map(i => i.id));
        return consoleGraphs.filter(g => !detachedIds.has(g.id));
    }, [consoleGraphs, detachedItems]);

    const GRAPHS_PER_PAGE = 4;
    const totalPages = Math.ceil(attachedGraphs.length / GRAPHS_PER_PAGE);
    
    // Safety check to reset pagination bounds when adding/removing configs.
    useEffect(() => {
        if (graphPage >= totalPages && totalPages > 0) {
            setGraphPage(0);
        }
    }, [totalPages, graphPage]);

    const currentGraphs = useMemo(() => {
        return attachedGraphs.slice(graphPage * GRAPHS_PER_PAGE, (graphPage + 1) * GRAPHS_PER_PAGE);
    }, [attachedGraphs, graphPage]);

    // THE FAIL-SAFE: Pad missing telemetry parameters so uPlot never crashes
    // Computed directly per render tick because DaemonSource/LegacySerialSource mutate plotData in place.
    const safePlotData = (() => {
        if (!plotData || !plotData[0]) return plotData;
        const paddedData = [...plotData];
        const timeLength = plotData[0].length;
        for (let i = 0; i <= 32; i++) {
            if (!paddedData[i] || paddedData[i].length !== timeLength) {
                paddedData[i] = Array(timeLength).fill(0);
            }
        }
        return paddedData;
    })();



    const executeHardwareConnection = async (finalSequence: SequenceItem[], finalUnit: 'ms' | 's', isPreset: boolean = false) => {

        setIsConfigModalOpen(false);
        resetData(); 
        setMapResetKey(k => k+1); 
        resetLayout();
        
        setLockedSequence(finalSequence);

        await legacySource.connect(finalSequence, finalUnit); 

    };

    const executeSimulation = () => {
        resetData(); 
        setMapResetKey(k => k+1); 
        resetLayout();

        const simSeq = PACKET_PRESETS[1].sequence.filter(s => s.type !== 'IGNORE' && s.type !== '');
        setLockedSequence(simSeq as SequenceItem[]);
        startSimulation('NOMINAL');
    };

    const getRotation = () => { return { x: currentPacket?.tilt_angle || 0, y: 0, z: 0 }; };

    // ─── HEADER ACTIONS ──────────────────────────────────────────
    const HeaderActions = (
        <div className="flex items-center gap-2.5">
            {/* SOURCE SWITCHER */}
            <div className="flex items-center bg-slate-200 dark:bg-slate-800 p-0.5 rounded-xl border border-slate-300 dark:border-slate-700 text-[10px] font-bold">
                <button
                    onClick={() => setSourceType('legacy_serial')}
                    className={`px-2.5 py-1 rounded-lg transition-all ${
                        sourceType === 'legacy_serial'
                            ? 'bg-blue-600 text-white shadow-sm'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                    title="Use browser Web Serial API"
                >
                    SERIAL
                </button>
                <button
                    onClick={() => setSourceType('daemon')}
                    className={`px-2.5 py-1 rounded-lg transition-all ${
                        sourceType === 'daemon'
                            ? 'bg-blue-600 text-white shadow-sm'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                    title="Use Rust daemon live stream (?source=daemon)"
                >
                    DAEMON (WS)
                </button>
            </div>

            {/* GAP INDICATOR PILL */}
            {sourceType === 'daemon' && (
                <div 
                    className={`flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-[10px] font-mono font-bold border transition-all ${
                        status.gapDetected || status.missedPackets > 0
                            ? 'bg-amber-500/20 text-amber-500 border-amber-500/40 animate-pulse shadow-sm'
                            : 'bg-emerald-500/10 text-emerald-500 border-emerald-500/20'
                    }`}
                    title={status.missedPackets > 0 ? `${status.missedPackets} packets missed` : 'No sequence gaps detected'}
                >
                    <span className={`w-1.5 h-1.5 rounded-full ${
                        status.gapDetected || status.missedPackets > 0 ? 'bg-amber-500 animate-ping' : 'bg-emerald-500'
                    }`} />
                    <span>{status.missedPackets > 0 ? `GAP: ${status.missedPackets}` : 'GAPS: 0'}</span>
                </div>
            )}

            {/* PARSE-TO-DRAW LATENCY PROBE BADGE & DEBUG PANEL */}
            <div className="relative">
                <button 
                    onClick={() => setShowLatencyModal(!showLatencyModal)}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-xl text-[10px] font-mono font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shadow-sm"
                    title="Parse-to-Draw Latency Probe (< 5ms budget)"
                >
                    <Zap size={12} className="text-amber-500" />
                    <span className="tabular-nums">{status.latencyMs !== undefined ? `${status.latencyMs.toFixed(1)}ms` : '--'}</span>
                </button>

                {showLatencyModal && (
                    <div className="absolute top-10 right-0 w-64 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl rounded-xl p-3.5 z-50 text-left">
                        <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800 mb-2.5">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                                Latency Probe
                            </span>
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-500 font-bold font-mono">
                                &lt; 5ms Budget
                            </span>
                        </div>
                        <div className="space-y-1.5 font-mono text-xs">
                            <div className="flex justify-between items-center">
                                <span className="text-slate-500 text-[11px]">p50:</span>
                                <span className="font-bold text-slate-800 dark:text-slate-200">{latencyMetrics.getStats().p50} ms</span>
                            </div>
                            <div className="flex justify-between items-center">
                                <span className="text-slate-500 text-[11px]">p95:</span>
                                <span className="font-bold text-emerald-500">{latencyMetrics.getStats().p95} ms</span>
                            </div>
                            <div className="flex justify-between items-center">
                                <span className="text-slate-500 text-[11px]">p99:</span>
                                <span className="font-bold text-slate-800 dark:text-slate-200">{latencyMetrics.getStats().p99} ms</span>
                            </div>
                            <div className="flex justify-between items-center pt-1.5 border-t border-slate-100 dark:border-slate-800 text-[10px]">
                                <span className="text-slate-500">Samples:</span>
                                <span className="text-slate-600 dark:text-slate-400 font-bold">{latencyMetrics.getStats().count}</span>
                            </div>
                        </div>
                        <button
                            onClick={() => latencyMetrics.reset()}
                            className="mt-2.5 w-full py-1 text-[9px] font-bold uppercase tracking-wider text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 bg-slate-100 dark:bg-slate-800 rounded transition-colors"
                        >
                            Reset Probe
                        </button>
                    </div>
                )}
            </div>

            {/* CONNECT / STOP BUTTON */}
            {!isSimulating && (
                !isConnected ? (
                    <button 
                        onClick={() => {
                            if (sourceType === 'daemon') {
                                daemonSource.connect();
                            } else {
                                setIsConfigModalOpen(true);
                            }
                        }} 
                        className="flex items-center gap-2 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl text-xs transition-all shadow-sm"
                    >
                        <Usb size={14} /> CONNECT
                    </button>
                ) : (
                    <button 
                        onClick={() => {
                            source.disconnect();
                        }} 
                        className="flex items-center gap-2 px-3 py-1.5 bg-red-500 hover:bg-red-600 text-white font-bold rounded-xl text-xs transition-all shadow-sm"
                    >
                        <StopCircle size={14} /> STOP
                    </button>
                )
            )}
            {!isConnected && sourceType === 'legacy_serial' && (
                <button onClick={() => {
                    if (isSimulating) {
                        stopSimulation();
                        resetData();
                        setLockedSequence([]);
                    } else {
                        executeSimulation();
                    }
                }} className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-bold transition-all border shadow-sm dark:shadow-none ${isSimulating ? "bg-amber-600 border-amber-500 text-white" : "bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300"}`}>
                    <Activity size={14} /> {isSimulating ? "END SIM" : "RUN SIM"}
                </button>
            )}
            {(isActive || (plotData && plotData[0] && plotData[0].length > 0)) && (
                <button onClick={() => downloadLog(activeParamTypes)} className="p-1.5 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl text-slate-600 dark:text-slate-400 border border-slate-300 dark:border-slate-800 flex items-center gap-2 text-[10px] font-bold uppercase transition-colors shadow-sm dark:shadow-none">
                    <Download size={12} /> CSV
                </button>
            )}

            
            <div className="relative">
                <button 
                    onClick={() => setShowInfo(!showInfo)} 
                    className={`p-1.5 rounded-md text-slate-600 dark:text-slate-400 border transition-colors shadow-sm flex items-center justify-center ${showInfo ? 'bg-indigo-100 dark:bg-indigo-900/40 border-indigo-300 dark:border-indigo-700 text-indigo-600 dark:text-indigo-400' : 'bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-300 dark:border-slate-800'}`}
                    title="View Expected Stream Formats"
                >
                    <Activity size={14} />
                </button>

                {showInfo && (
                    <div className="absolute top-10 right-0 w-[420px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl rounded-xl p-4 z-50 text-left">
                        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200 mb-3 border-b border-slate-100 dark:border-slate-800 pb-2">Expected Serial Streams</h3>
                        <div className="space-y-3">
                            <div>
                                <span className="text-[10px] text-blue-600 dark:text-blue-400 font-bold uppercase tracking-wide">Standard CSV Sequence</span>
                                <code className="block mt-1 text-[10px] bg-slate-100 dark:bg-black p-2 rounded-lg font-mono text-emerald-600 dark:text-emerald-400">Time,Val1,Val2...</code>
                            </div>
                            <div>
                                <span className="text-[10px] text-orange-600 dark:text-orange-400 font-bold uppercase tracking-wide">Receiver Node (LoRa)</span>
                                <code className="block mt-1 text-[10px] bg-slate-100 dark:bg-black p-2 rounded-lg font-mono text-emerald-600 dark:text-emerald-400">+RCV=Addr,Len,Time,Val1,Val2,RSSI,SNR</code>
                            </div>
                        </div>
                    </div>
                )}
            </div>


            {isActive && (
                <div className="flex items-center gap-2 ml-1">
                    <div className="relative group">
                        <select
                            className="appearance-none flex items-center gap-2 pl-8 pr-4 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-700 dark:text-slate-300 transition-colors shadow-sm cursor-pointer outline-none hover:bg-slate-50 dark:hover:bg-slate-800"
                            value=""
                            onChange={(e) => applyPreset(e.target.value)}
                        >
                            <option value="" disabled hidden>Presets</option>
                            {LAYOUT_PRESETS.map(preset => (
                                <option key={preset.id} value={preset.id}>{preset.name}</option>
                            ))}
                        </select>
                        <div className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none text-slate-500">
                            <Layout size={14} />
                        </div>
                        <div className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none text-slate-500">
                            <ChevronDown size={12} />
                        </div>
                    </div>
                </div>
            )}
        </div>
    );

    // ─── RENDER ──────────────────────────────────────────────────
    return (
        <div className="h-screen flex flex-col bg-slate-100 dark:bg-slate-950 text-slate-900 dark:text-white overflow-hidden relative transition-colors duration-300">
            <Header actions={HeaderActions} isDark={isDark} toggleTheme={toggleTheme} activeTab={activeTab} onTabChange={onTabChange} />

            {/* CONFIG MODAL */}
            <FlightConfigModal 
                isOpen={isConfigModalOpen} 
                onClose={() => setIsConfigModalOpen(false)} 
                onExecute={executeHardwareConnection} 
            />



            {/* MAIN WORKSPACE - Drop Zone spans entire screen */}
            <div 
                className="relative flex-1 flex min-h-0"
                id="workspace-bounds"
                onPointerMove={handleWorkspacePointerMove}
                onPointerUp={clearPointerInteractions}
                onPointerLeave={clearPointerInteractions}
                onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                }}
                onDrop={handleWorkspaceDrop}
            >
                
                {/* TELEMETRY STRIP (left pane) */}
                <TelemetryStrip 
                    data={currentPacket} 
                    isActive={isViewingData}
                    activeParamTypes={activeParamTypes}
                    detachedItems={detachedItems}
                    setDetachedItems={setDetachedItems}
                    sendCommand={sendCommand}
                    logs={logs}
                    clearLogs={clearLogs}
                    isConsoleExpanded={isConsoleExpanded}
                    setIsConsoleExpanded={setIsConsoleExpanded}
                />
                
                {/* STATUS TABS - Center Top */}
                {isViewingData && (
                    <div 
                        className="absolute top-4 h-[88px] z-20 flex gap-4 pointer-events-none"
                        style={{ left: '336px', right: '336px' }}
                    >
                        <div className="flex-1 pointer-events-auto h-full">
                            <RocketStatus state={currentPacket?.state || 0} className="w-full" />
                        </div>
                        
                        {/* LAST COORDINATE SECTION */}
                        <div className="flex-1 bg-slate-900/80 dark:bg-black/60 backdrop-blur-xl rounded-2xl border border-white/10 shadow-2xl p-2 flex flex-col justify-center pointer-events-auto transition-colors border-t-2 border-t-indigo-500 h-full relative overflow-hidden">
                            <div className="absolute top-2 left-3 flex items-center gap-1">
                                <MapPin size={10} className="text-indigo-400"/> 
                                <span className="text-[9px] font-bold text-slate-400 tracking-widest uppercase">COORDINATE</span>
                            </div>
                            <div className="flex items-end justify-center px-1 pt-4 gap-1.5">
                                <div className="flex flex-col items-end">
                                    <span className="text-[8px] font-bold text-slate-500 uppercase tracking-wider leading-none mb-1">LAT</span>
                                    <span className="text-xl font-mono font-black tabular-nums tracking-tight text-white leading-none">{currentPacket?.lat !== undefined ? currentPacket.lat.toFixed(5) : '---.-----'}</span>
                                </div>
                                <span className="text-slate-500 font-bold text-xl leading-none pb-0.5">,</span>
                                <div className="flex flex-col items-start">
                                    <span className="text-[8px] font-bold text-slate-500 uppercase tracking-wider leading-none mb-1">LON</span>
                                    <span className="text-xl font-mono font-black tabular-nums tracking-tight text-white leading-none">{currentPacket?.lon !== undefined ? currentPacket.lon.toFixed(5) : '---.-----'}</span>
                                </div>
                            </div>
                        </div>
                        
                        {/* SENSOR HEALTH SECTION */}
                        <div className="flex-1 bg-slate-900/80 dark:bg-black/60 backdrop-blur-xl rounded-2xl border border-white/10 shadow-2xl p-3 flex flex-col justify-center pointer-events-auto transition-colors border-t-2 border-t-emerald-500 h-full">
                            <div className="flex items-center justify-between pb-1.5 border-b border-white/10 mb-2">
                                <span className="text-[10px] font-bold text-slate-400 tracking-widest uppercase flex items-center gap-1">
                                    <CheckCircle2 size={12} className="text-emerald-400"/> 
                                    SENSOR HEALTH
                                </span>
                            </div>
                            <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                                {[
                                    { label: 'BARO', value: bitmaskStr ? bitmaskStr[0] : null },
                                    { label: 'IMU', value: bitmaskStr ? bitmaskStr[1] : null },
                                    { label: 'ACCL', value: bitmaskStr ? bitmaskStr[2] : null },
                                    { label: 'GPS', value: bitmaskStr ? bitmaskStr[3] : null },
                                ].map((sensor) => (
                                    <div key={sensor.label} className="flex justify-between items-center bg-white/5 rounded px-2 py-0.5">
                                        <span className="text-[9px] font-bold text-slate-300 uppercase tracking-wider">{sensor.label}</span>
                                        <div className="flex items-center gap-1.5">
                                            <span className={`text-[8px] font-bold ${sensor.value === '1' ? 'text-emerald-400' : (sensor.value === '0' ? 'text-red-400' : 'text-slate-500')}`}>
                                                {sensor.value === '1' ? 'OK' : (sensor.value === '0' ? 'FAULT' : 'N/A')}
                                            </span>
                                            <div className={`w-1.5 h-1.5 rounded-full ${sensor.value === '1' ? 'bg-emerald-500 shadow-[0_0_5px_rgba(16,185,129,0.5)]' : (sensor.value === '0' ? 'bg-red-500 shadow-[0_0_5px_rgba(239,68,68,0.5)]' : 'bg-slate-500')}`} />
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                        
                        {/* LORA STATS SECTION */}
                        <div className="flex-1 bg-slate-900/80 dark:bg-black/60 backdrop-blur-xl rounded-2xl border border-white/10 shadow-2xl p-3 flex flex-col justify-center pointer-events-auto transition-colors border-t-2 border-t-cyan-500 h-full">
                            <div className="flex items-center justify-between pb-1.5 border-b border-white/10 mb-2">
                                <span className="text-[10px] font-bold text-slate-400 tracking-widest uppercase flex items-center gap-1">
                                    <Activity size={12} className="text-cyan-400"/> 
                                    LORA LINK
                                </span>
                            </div>
                            <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                                <div className="flex justify-between items-center">
                                    <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">RSSI</span>
                                    <span className="text-xs font-mono font-bold tracking-tight text-white">{currentPacket?.rssi !== undefined ? `${currentPacket.rssi} dBm` : '---'}</span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">SNR</span>
                                    <span className="text-xs font-mono font-bold tracking-tight text-white">{currentPacket?.snr !== undefined ? `${currentPacket.snr} dB` : '---'}</span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">ADDR</span>
                                    <span className="text-xs font-mono font-bold tracking-tight text-slate-300">{currentPacket?.address !== undefined ? currentPacket.address : '---'}</span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">LEN</span>
                                    <span className="text-xs font-mono font-bold tracking-tight text-slate-300">{currentPacket?.length !== undefined ? `${currentPacket.length} B` : '---'}</span>
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* LARGE 3D MAP */}
                <div 
                    className="absolute z-10 bg-slate-900 rounded-2xl overflow-hidden shadow-2xl pointer-events-auto border border-slate-200 dark:border-white/10"
                    style={{ 
                        left: !isViewingData ? '16px' : (!isMapManual ? '336px' : `${mapGeometry.x}px`),
                        right: !isViewingData ? '16px' : (!isMapManual ? '336px' : undefined),
                        top: !isViewingData ? '16px' : (!isMapManual ? '120px' : `${mapGeometry.y}px`),
                        bottom: !isViewingData ? '16px' : (!isMapManual ? '16px' : undefined),
                        width: (isViewingData && isMapManual) ? `${mapGeometry.width}px` : undefined,
                        height: (isViewingData && isMapManual) ? `${mapGeometry.height}px` : undefined,
                        transition: resizingNode?.type === 'map' || isMapManual ? 'none' : 'all 0.5s cubic-bezier(0.16,1,0.3,1)'
                     }}
                >
                    {/* CENTERED DRAG HANDLE FOR MAP */}
                    <div 
                        className="absolute top-1.5 left-1/2 -translate-x-1/2 h-4 w-28 bg-slate-200/90 dark:bg-slate-800/90 hover:bg-slate-300 dark:hover:bg-slate-700 rounded-full backdrop-blur-md z-40 cursor-grab active:cursor-grabbing border border-slate-300/80 dark:border-white/10 flex items-center justify-center transition-all shadow-sm group"
                        onPointerDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            
                            let startX = mapGeometry.x;
                            let startY = mapGeometry.y;

                            if (!isMapManual) {
                                startX = WORKSPACE_DEFAULT_MAP_LEFT;
                                startY = isActive ? WORKSPACE_ACTIVE_TOP : WORKSPACE_IDLE_TOP;
                                const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
                                setMapGeometry({ x: startX, y: startY, width: rect.width, height: rect.height });
                                setIsMapManual(true);
                            }
                            
                            setDraggingNode({ 
                                id: 'main-map', type: 'map', 
                                startX: e.clientX, startY: e.clientY, 
                                startLeft: startX, startTop: startY 
                            });
                        }}
                        title="Drag to reposition panel"
                    >
                        {/* Drag Handle Grip Icon */}
                        <div className="w-8 h-1 rounded-full bg-slate-400/80 dark:bg-slate-500/80 group-hover:bg-slate-600 dark:group-hover:bg-slate-300 transition-colors pointer-events-none" />
                    </div>

                    {/* RESIZE HANDLE */}
                    <div 
                        className="absolute bottom-0 right-0 w-6 h-6 z-50 cursor-se-resize flex items-end justify-end p-1.5 opacity-50 hover:opacity-100"
                        onPointerDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
                            if (!isMapManual) {
                                const startX = WORKSPACE_DEFAULT_MAP_LEFT;
                                const startY = isActive ? WORKSPACE_ACTIVE_TOP : WORKSPACE_IDLE_TOP;
                                setMapGeometry({ x: startX, y: startY, width: rect.width, height: rect.height });
                            }
                            setResizingNode({ id: 'main-map', type: 'map', startX: e.clientX, startY: e.clientY, startW: rect.width, startH: rect.height });
                        }}
                    >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" className="text-white/70">
                            <path d="M21 15L15 21M21 8L8 21" strokeLinecap="round"/>
                        </svg>
                    </div>

                    <ClientOnly>
                        <FlightMapContainer
                            key={mapResetKey}
                            source={source}
                            currentPacket={currentPacket}
                            trajectory={trajectory}
                            isDark={isDark}
                            sharedHoverTime={sharedHoverTime}
                            onSharedHoverTime={setSharedHoverTime}
                        />
                    </ClientOnly>

                    {!isViewingData && (
                        <div className="absolute inset-0 z-[60] flex items-center justify-center bg-slate-900/30 dark:bg-black/40 backdrop-blur-[4px] pointer-events-none transition-all duration-500">
                            <div className="px-10 py-6 bg-white/10 dark:bg-black/40 backdrop-blur-xl border border-white/20 rounded-3xl shadow-2xl flex flex-col items-center gap-4 transform translate-y-[-20px]">
                                <Activity className="text-blue-500 dark:text-blue-400 animate-pulse" size={40} />
                                <span className="text-2xl md:text-3xl font-black tracking-[0.25em] text-white uppercase drop-shadow-lg">
                                    SYSTEM STANDBY
                                </span>
                                <span className="text-sm font-bold tracking-[0.2em] text-white/70 uppercase">
                                    Awaiting Telemetry Connection
                                </span>
                            </div>
                        </div>
                    )}
                </div>

                    {/* RENDER DETACHED ITEMS (Floating over ENTIRE screen) */}
                    {isViewingData && detachedItems.map(item => {
                        const handleDragStart = (e: React.DragEvent) => {
                            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                            e.dataTransfer.setData('text/plain', JSON.stringify({ 
                                id: item.id, type: item.type, width: item.width, height: item.height 
                            }));
                            e.dataTransfer.setData('offset-x', (e.clientX - rect.left).toString());
                            e.dataTransfer.setData('offset-y', (e.clientY - rect.top).toString());
                            
                            requestAnimationFrame(() => {
                                if (e.target instanceof HTMLElement) {
                                    e.target.style.opacity = '0';
                                }
                            });
                        };

                        const handleDragEnd = (e: React.DragEvent) => {
                            if (e.target instanceof HTMLElement) {
                                e.target.style.opacity = '1';
                            }
                        };

                        const closeBtn = (
                            <button 
                                onClick={(e) => {
                                    e.stopPropagation();

                                    setDetachedItems(prev => prev.filter(i => !(i.id === item.id && i.type === item.type)));
                                }}
                                className="absolute -top-2 -right-2 w-5 h-5 bg-red-500 rounded-full flex items-center justify-center text-white hover:bg-red-600 z-50 shadow-lg opacity-0 group-hover:opacity-100 transition-opacity"
                            >
                                <X size={12} strokeWidth={3} />
                            </button>
                        );
                        
                        const resizeHandle = (
                            <div 
                                className="absolute bottom-0 right-0 w-6 h-6 z-50 cursor-se-resize flex items-end justify-end p-1 opacity-0 group-hover:opacity-100 transition-opacity"
                                onPointerDown={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
                                    setResizingNode({ id: item.id, type: item.type, startX: e.clientX, startY: e.clientY, startW: rect.width, startH: rect.height });
                                }}
                            >
                                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="4" className={isDark ? "text-white/40" : "text-black/40"}>
                                    <path d="M21 15L15 21M21 8L8 21" strokeLinecap="round"/>
                                </svg>
                            </div>
                        );

                        if (item.type === 'card') {
                            const cardDef = CARD_DEFS.find(c => c.id === item.id);
                            if (!cardDef) return null;
                            return (
                                <div 
                                    key={`detached-card-${item.id}`} 
                                    className="absolute z-30 cursor-grab active:cursor-grabbing hover:z-40 group" 
                                    style={{ 
                                        left: item.x, top: item.y, 
                                        width: 290, 
                                        height: 100
                                    }}
                                    draggable
                                    onDragStart={handleDragStart}
                                    onDragEnd={handleDragEnd}
                                >
                                    <div className="relative w-full h-full pointer-events-none transform origin-top-left transition-transform duration-75">
                                        {cardDef.subs ? (
                                            <MultiCard card={cardDef} data={currentPacket} index={0} visible={true} />
                                        ) : (
                                            <SoloCard card={cardDef} data={currentPacket} index={0} visible={true} />
                                        )}
                                    </div>
                                    {closeBtn}
                                </div>
                            );
                        } else {
                            const graphDef = consoleGraphs.find(g => g.id === item.id);
                            if (!graphDef) return null;
                            return (
                                <div 
                                    key={`detached-graph-${item.id}`} 
                                    className="absolute z-30 group cursor-grab active:cursor-grabbing hover:z-40" 
                                    style={{ 
                                        left: item.x, top: item.y, 
                                        width: item.width || 320, 
                                        height: item.height || 180
                                    }}
                                    draggable
                                    onDragStart={handleDragStart}
                                    onDragEnd={handleDragEnd}
                                >
                                    <div className="relative w-full h-full pointer-events-none">
                                        <GraphGrid 
                                            data={safePlotData as any} 
                                            isDark={isDark} 
                                            customConfigs={[graphDef]} 
                                            mapResetKey={mapResetKey}
                                            forceVertical={false}
                                            source={source}
                                            sharedHoverTime={sharedHoverTime}
                                        />
                                    </div>
                                    {closeBtn}
                                    {resizeHandle}
                                </div>
                            );
                        }
                    })}

                {/* GRAPHS - Right Side Pane (320px wide) */}
                {isViewingData && consoleGraphs.length > 0 && (
                    <div className="absolute right-0 top-0 bottom-0 w-[320px] z-10 flex flex-col bg-slate-100 dark:bg-slate-950 border-l border-slate-200 dark:border-white/10"
                         style={{ display: attachedGraphs.length === 0 && detachedItems.length > 0 ? 'none' : 'flex' }}
                    >
                        <div className="flex-1 overflow-hidden pt-[88px] pb-4 px-2">
                            <GraphGrid 
                                data={safePlotData as any} 
                                isDark={isDark} 
                                customConfigs={currentGraphs} 
                                mapResetKey={mapResetKey} 
                                forceVertical={true} 
                                isDetachable={true}
                                source={source}
                                sharedHoverTime={sharedHoverTime}
                            />
                        </div>
                        
                        {/* PAGINATION */}
                        {totalPages > 1 && (
                            <div className="h-12 border-t border-slate-200 dark:border-white/10 flex items-center justify-between px-4 bg-white/50 dark:bg-black/20">
                                <button 
                                    onClick={() => setGraphPage(p => Math.max(0, p - 1))}
                                    disabled={graphPage === 0}
                                    className="p-1 px-3 rounded-lg border border-slate-300 dark:border-slate-700 disabled:opacity-30 enabled:hover:bg-slate-200 dark:enabled:hover:bg-slate-800 transition-colors"
                                >
                                    <ChevronDown className="rotate-90" size={14} />
                                </button>
                                <span className="text-xs font-bold text-slate-500 tracking-widest">
                                    PAGE {graphPage + 1}/{totalPages}
                                </span>
                                <button 
                                    onClick={() => setGraphPage(p => Math.min(totalPages - 1, p + 1))}
                                    disabled={graphPage === totalPages - 1}
                                    className="p-1 px-3 rounded-lg border border-slate-300 dark:border-slate-700 disabled:opacity-30 enabled:hover:bg-slate-200 dark:enabled:hover:bg-slate-800 transition-colors"
                                >
                                    <ChevronUp className="rotate-90" size={14} />
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}