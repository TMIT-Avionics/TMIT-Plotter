"use client";
import React, { useState, useEffect, useCallback } from 'react';
import { 
    Radio, 
    Wifi, 
    CheckCircle2, 
    AlertTriangle, 
    XCircle, 
    Power, 
    Copy, 
    Check, 
    RefreshCw, 
    HardDrive, 
    Database, 
    Clock, 
    Users, 
    ExternalLink,
    Lock,
    KeyRound
} from 'lucide-react';
import { tmitFetch, getStoredAuthToken, setStoredAuthToken } from '../utils/api';

export interface SerialPortInfo {
    port_name: string;
    port_type: string;
    manufacturer: string | null;
    product: string | null;
    vid: number | null;
    pid: number | null;
    is_candidate: boolean;
}

export interface SerialStatus {
    connected: boolean;
    port_name: string | null;
    baud_rate: number | null;
    error_message: string | null;
}

export interface NetworkInfo {
    host_urls: string[];
    lan_ips: string[];
    primary_url: string;
    port: number;
    auth_token: string;
    qr_svg: string;
    is_public: boolean;
}

export interface SelfCheckResult {
    serial_connected: boolean;
    serial_port: string | null;
    disk_space_bytes: number;
    disk_space_mb: number;
    low_disk_warning: boolean;
    db_writable: boolean;
    clock_synced: boolean;
    connected_clients: number;
    all_ok: boolean;
}

interface FieldModalsProps {
    activeModal: 'serial' | 'network' | 'self_check' | 'shutdown' | null;
    onClose: () => void;
    onSerialChange?: () => void;
}

export default function FieldModals({ activeModal, onClose, onSerialChange }: FieldModalsProps) {
    // Serial state
    const [ports, setPorts] = useState<SerialPortInfo[]>([]);
    const [serialStatus, setSerialStatus] = useState<SerialStatus>({
        connected: false,
        port_name: null,
        baud_rate: null,
        error_message: null
    });
    const [selectedPort, setSelectedPort] = useState<string>('');
    const [baudRate, setBaudRate] = useState<number>(115200);
    const [serialLoading, setSerialLoading] = useState(false);
    const [serialError, setSerialError] = useState<string | null>(null);

    // Network / QR state
    const [networkInfo, setNetworkInfo] = useState<NetworkInfo | null>(null);
    const [networkLoading, setNetworkLoading] = useState(false);
    const [networkError, setNetworkError] = useState<string | null>(null);
    const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
    const [copiedToken, setCopiedToken] = useState(false);
    const [remoteTokenInput, setRemoteTokenInput] = useState('');
    const [tokenSaved, setTokenSaved] = useState(false);

    // Self check state
    const [selfCheck, setSelfCheck] = useState<SelfCheckResult | null>(null);
    const [selfCheckLoading, setSelfCheckLoading] = useState(false);

    // Shutdown state
    const [shuttingDown, setShuttingDown] = useState(false);
    const [shutdownComplete, setShutdownComplete] = useState(false);

    const loadSerialData = useCallback(async () => {
        setSerialLoading(true);
        setSerialError(null);
        try {
            const [portsRes, statusRes] = await Promise.all([
                tmitFetch('/api/ports'),
                tmitFetch('/api/serial/status')
            ]);
            if (portsRes.ok) {
                const p: SerialPortInfo[] = await portsRes.json();
                setPorts(p);
                if (p.length > 0) {
                    const candidate = p.find(x => x.is_candidate);
                    setSelectedPort(prev => prev || (candidate ? candidate.port_name : p[0].port_name));
                }
            }
            if (statusRes.ok) {
                const s: SerialStatus = await statusRes.json();
                setSerialStatus(s);
                if (s.connected && s.port_name) {
                    setSelectedPort(s.port_name);
                }
            }
        } catch (err) {
            console.error('Failed to load serial data:', err);
        } finally {
            setSerialLoading(false);
        }
    }, []);

    const loadNetworkData = useCallback(async () => {
        setNetworkLoading(true);
        setNetworkError(null);
        try {
            const res = await tmitFetch('/api/network');
            if (res.ok) {
                const data: NetworkInfo = await res.json();
                setNetworkInfo(data);
            } else {
                setNetworkInfo(null);
                setNetworkError(`Backend returned HTTP ${res.status} for /api/network`);
            }
            setRemoteTokenInput(getStoredAuthToken());
        } catch (err: any) {
            setNetworkInfo(null);
            setNetworkError(err?.message || 'Unable to reach ground station daemon');
            console.error('Failed to load network info:', err);
        } finally {
            setNetworkLoading(false);
        }
    }, []);

    const loadSelfCheckData = useCallback(async () => {
        setSelfCheckLoading(true);
        try {
            const res = await tmitFetch('/api/self_check');
            if (res.ok) {
                const data: SelfCheckResult = await res.json();
                setSelfCheck(data);
            }
        } catch (err) {
            console.error('Failed to load self check:', err);
        } finally {
            setSelfCheckLoading(false);
        }
    }, []);

    // Load active modal data
    useEffect(() => {
        if (!activeModal) return;

        if (activeModal === 'serial') {
            loadSerialData();
        } else if (activeModal === 'network') {
            loadNetworkData();
        } else if (activeModal === 'self_check') {
            loadSelfCheckData();
        }
    }, [activeModal, loadSerialData, loadNetworkData, loadSelfCheckData]);

    const handleConnectSerial = async () => {
        if (!selectedPort) return;
        setSerialLoading(true);
        setSerialError(null);
        try {
            const res = await tmitFetch('/api/serial/connect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ port: selectedPort, baud_rate: baudRate })
            });
            const data = await res.json();
            if (!res.ok) {
                setSerialError(data.message || data.error || 'Failed to connect to serial port');
            } else {
                setSerialStatus(data);
                if (onSerialChange) onSerialChange();
            }
        } catch (err: any) {
            setSerialError(err.message || 'Network error connecting to serial port');
        } finally {
            setSerialLoading(false);
        }
    };

    const handleDisconnectSerial = async () => {
        setSerialLoading(true);
        setSerialError(null);
        try {
            const res = await tmitFetch('/api/serial/disconnect', { method: 'POST' });
            const data = await res.json();
            setSerialStatus(data);
            if (onSerialChange) onSerialChange();
        } catch (err: any) {
            setSerialError(err.message || 'Error disconnecting serial');
        } finally {
            setSerialLoading(false);
        }
    };

    const handleSaveToken = () => {
        setStoredAuthToken(remoteTokenInput);
        setTokenSaved(true);
        setTimeout(() => setTokenSaved(false), 2000);
    };

    const handleCopy = (text: string, isToken: boolean = false) => {
        navigator.clipboard.writeText(text);
        if (isToken) {
            setCopiedToken(true);
            setTimeout(() => setCopiedToken(false), 2000);
        } else {
            setCopiedUrl(text);
            setTimeout(() => setCopiedUrl(null), 2000);
        }
    };

    const handleShutdown = async () => {
        setShuttingDown(true);
        try {
            await tmitFetch('/api/shutdown', { method: 'POST' });
            setShutdownComplete(true);
        } catch (err) {
            // Server shutting down might close connection abruptly
            setShutdownComplete(true);
        } finally {
            setShuttingDown(false);
        }
    };

    if (!activeModal) return null;

    return (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-slate-950/70 backdrop-blur-md p-4 transition-all">
            <div className="bg-white dark:bg-slate-900 w-full max-w-xl rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[90vh]">
                
                {/* 1. SERIAL PORT PICKER MODAL */}
                {activeModal === 'serial' && (
                    <>
                        <div className="p-5 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center bg-slate-50 dark:bg-slate-900/60">
                            <div className="flex items-center gap-2.5">
                                <Radio className="text-blue-600 dark:text-blue-400" size={20} />
                                <h2 className="text-base font-bold text-slate-900 dark:text-white">Telemetry Radio Port Picker</h2>
                            </div>
                            <button onClick={loadSerialData} disabled={serialLoading} className="p-1.5 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg text-slate-500 transition-colors" title="Refresh ports">
                                <RefreshCw size={16} className={serialLoading ? "animate-spin" : ""} />
                            </button>
                        </div>

                        <div className="p-6 overflow-y-auto space-y-5">
                            {/* Status Banner */}
                            <div className={`p-4 rounded-xl border flex items-center justify-between ${serialStatus.connected ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300' : 'bg-slate-100 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'}`}>
                                <div className="flex items-center gap-3">
                                    <div className={`w-3 h-3 rounded-full ${serialStatus.connected ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`} />
                                    <div>
                                        <div className="text-xs font-bold uppercase tracking-wider">
                                            {serialStatus.connected ? `Connected: ${serialStatus.port_name}` : 'Transceiver Disconnected'}
                                        </div>
                                        {serialStatus.connected && (
                                            <div className="text-[11px] opacity-80">{serialStatus.baud_rate} Baud • Streaming Live Telemetry</div>
                                        )}
                                    </div>
                                </div>
                                {serialStatus.connected && (
                                    <button 
                                        onClick={handleDisconnectSerial} 
                                        disabled={serialLoading}
                                        className="px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg shadow-sm transition-all"
                                    >
                                        Disconnect
                                    </button>
                                )}
                            </div>

                            {/* Error Banner */}
                            {serialError && (
                                <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 flex items-start gap-3">
                                    <AlertTriangle className="shrink-0 mt-0.5" size={18} />
                                    <div className="text-xs space-y-1">
                                        <div className="font-bold">Connection Failed</div>
                                        <div>{serialError}</div>
                                    </div>
                                </div>
                            )}

                            {/* Port Selection */}
                            <div className="space-y-3">
                                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
                                    Available Serial Devices ({ports.length})
                                </label>
                                {ports.length === 0 ? (
                                    <div className="p-6 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl text-center text-xs text-slate-500">
                                        No serial devices detected. Plug in your USB transceiver (CP210x, FTDI, CH340) and click refresh.
                                    </div>
                                ) : (
                                    <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                                        {ports.map((p) => {
                                            const isSelected = selectedPort === p.port_name;
                                            return (
                                                <div 
                                                    key={p.port_name} 
                                                    onClick={() => setSelectedPort(p.port_name)}
                                                    className={`p-3 rounded-xl border text-xs cursor-pointer transition-all flex items-center justify-between ${isSelected ? 'border-blue-500 bg-blue-50/70 dark:bg-blue-950/30 text-blue-900 dark:text-blue-100 shadow-sm' : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 text-slate-700 dark:text-slate-300'}`}
                                                >
                                                    <div className="space-y-1">
                                                        <div className="flex items-center gap-2">
                                                            <span className="font-bold font-mono text-sm">{p.port_name}</span>
                                                            {p.is_candidate && (
                                                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 dark:bg-blue-900/60 text-blue-700 dark:text-blue-300">
                                                                    RADIO CHIP
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                                            {p.product || p.manufacturer || 'Serial Transceiver Device'} 
                                                            {p.vid && p.pid ? ` (VID: ${p.vid.toString(16).padStart(4, '0')}, PID: ${p.pid.toString(16).padStart(4, '0')})` : ''}
                                                        </div>
                                                    </div>
                                                    <div className={`w-4 h-4 rounded-full border flex items-center justify-center ${isSelected ? 'border-blue-600 bg-blue-600' : 'border-slate-400'}`}>
                                                        {isSelected && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>

                            {/* Baud Rate Selector */}
                            <div className="grid grid-cols-2 gap-4">
                                <div className="space-y-1.5">
                                    <label className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">Baud Rate</label>
                                    <select 
                                        value={baudRate} 
                                        onChange={(e) => setBaudRate(Number(e.target.value))}
                                        className="w-full p-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-medium text-slate-900 dark:text-white outline-none focus:border-blue-500"
                                    >
                                        <option value={9600}>9600 Baud</option>
                                        <option value={19200}>19200 Baud</option>
                                        <option value={38400}>38400 Baud</option>
                                        <option value={57600}>57600 Baud</option>
                                        <option value={115200}>115200 Baud (Default)</option>
                                        <option value={230400}>230400 Baud</option>
                                        <option value={460800}>460800 Baud</option>
                                        <option value={921600}>921600 Baud</option>
                                    </select>
                                </div>
                                <div className="flex items-end">
                                    <button 
                                        onClick={handleConnectSerial}
                                        disabled={!selectedPort || serialLoading}
                                        className="w-full py-2.5 px-4 bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white font-bold rounded-xl text-xs transition-all shadow-sm"
                                    >
                                        {serialLoading ? 'Connecting...' : serialStatus.connected ? 'Re-Connect' : 'Connect Radio'}
                                    </button>
                                </div>
                            </div>
                        </div>

                        <div className="p-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 flex justify-end">
                            <button onClick={onClose} className="px-4 py-2 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-xl transition-all">
                                Close
                            </button>
                        </div>
                    </>
                )}

                {/* 2. TEAMMATE HOTSPOT & QR CODE MODAL */}
                {activeModal === 'network' && (
                    <>
                        <div className="p-5 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center bg-slate-50 dark:bg-slate-900/60">
                            <div className="flex items-center gap-2.5">
                                <Wifi className="text-emerald-600 dark:text-emerald-400" size={20} />
                                <h2 className="text-base font-bold text-slate-900 dark:text-white">Connect Teammates (Wi-Fi / Hotspot)</h2>
                            </div>
                            <button onClick={loadNetworkData} disabled={networkLoading} className="p-1.5 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg text-slate-500 transition-colors" title="Refresh network">
                                <RefreshCw size={16} className={networkLoading ? "animate-spin" : ""} />
                            </button>
                        </div>

                        <div className="p-6 overflow-y-auto space-y-6">
                            {networkLoading && !networkInfo && (
                                <div className="p-8 flex flex-col items-center justify-center gap-3 text-slate-500">
                                    <RefreshCw size={24} className="animate-spin text-blue-500" />
                                    <span className="text-xs font-bold uppercase tracking-wider">Querying network interfaces...</span>
                                </div>
                            )}

                            {!networkInfo && !networkLoading && (
                                <div className="p-4 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 flex items-start gap-3">
                                    <AlertTriangle size={22} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                                    <div className="space-y-1 text-xs">
                                        <div className="font-bold text-sm">GROUND STATION DAEMON DISCONNECTED</div>
                                        <p className="opacity-90">
                                            QR generation and LAN access URLs are served by the Rust daemon (<code className="font-mono">/api/network</code>), not <code className="font-mono">next dev</code>. Start the daemon with{' '}
                                            <code className="font-mono bg-black/10 dark:bg-black/30 px-1 py-0.5 rounded text-[11px]">./daemon/target/release/daemon</code>{' '}
                                            (or rebuild via <code className="font-mono bg-black/10 dark:bg-black/30 px-1 py-0.5 rounded text-[11px]">./scripts/build_release.sh</code>), then click refresh.
                                        </p>
                                        {networkError && (
                                            <p className="font-mono text-[11px] opacity-75">{networkError}</p>
                                        )}
                                    </div>
                                </div>
                            )}

                            {networkInfo && (
                                <>
                            {/* Warning when LAN sharing is off or no LAN IP is available */}
                            {(!networkInfo.is_public || networkInfo.lan_ips.length === 0) && (
                                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 flex items-start gap-2.5 text-xs">
                                    <AlertTriangle size={16} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                                    <div>
                                        {!networkInfo.is_public ? (
                                            <span>
                                                LAN access is disabled (<code className="font-mono">public = false</code> in <code className="font-mono">tmit.toml</code>). Only localhost connections are accepted.
                                            </span>
                                        ) : (
                                            <span>
                                                No active Wi-Fi or Hotspot IPv4 interface detected. Connect to a Wi-Fi network or enable Mobile Hotspot, then refresh.
                                            </span>
                                        )}
                                    </div>
                                </div>
                            )}

                            {/* QR Code and Instructions */}
                            <div className="flex flex-col sm:flex-row items-center gap-6 bg-slate-50 dark:bg-slate-800/40 p-5 rounded-2xl border border-slate-200 dark:border-slate-800">
                                {networkInfo.qr_svg ? (
                                    <div className="bg-white p-3 rounded-xl shadow-md border border-slate-200 shrink-0 flex items-center justify-center w-44 h-44">
                                        {/* eslint-disable-next-line @next/next/no-img-element */}
                                        <img
                                            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(networkInfo.qr_svg)}`}
                                            alt={`QR code for ${networkInfo.primary_url}`}
                                            className="w-full h-full object-contain"
                                        />
                                    </div>
                                ) : (
                                    <div className="w-44 h-44 bg-slate-200 dark:bg-slate-800 rounded-xl flex items-center justify-center text-xs text-slate-400">
                                        QR Unavailable
                                    </div>
                                )}
                                <div className="space-y-2 text-left min-w-0">
                                    <span className="px-2.5 py-1 rounded-full text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 uppercase tracking-wider">
                                        Instant Mobile Access
                                    </span>
                                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">Scan with Camera or Tablet</h3>
                                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                                        Teammates connected to the same Wi-Fi or Mobile Hotspot can scan this QR code to view real-time telemetry, charts, and flight maps.
                                    </p>
                                    {networkInfo.primary_url && (
                                        <div className="pt-1">
                                            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                                                QR Target URL
                                            </span>
                                            <code className="text-xs font-mono font-semibold text-blue-600 dark:text-blue-400 break-all">
                                                {networkInfo.primary_url}
                                            </code>
                                        </div>
                                    )}
                                </div>
                            </div>

                            {/* Direct Host URLs */}
                            <div className="space-y-2">
                                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
                                    Host LAN Access URLs ({networkInfo.host_urls.length})
                                </label>
                                <div className="space-y-2">
                                    {networkInfo.host_urls.map((url) => {
                                        const isPrimary = url === networkInfo.primary_url;
                                        return (
                                            <div key={url} className="flex items-center justify-between p-2.5 bg-slate-100 dark:bg-slate-800/80 rounded-xl text-xs font-mono">
                                                <div className="flex items-center gap-2 min-w-0 mr-2">
                                                    <span className="truncate">{url}</span>
                                                    {isPrimary && (
                                                        <span className="px-1.5 py-0.5 rounded text-[9px] font-sans font-bold uppercase bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0">
                                                            QR Primary
                                                        </span>
                                                    )}
                                                </div>
                                                <button 
                                                    onClick={() => handleCopy(url, false)} 
                                                    className="px-2.5 py-1 bg-white dark:bg-slate-700 border border-slate-200 dark:border-slate-600 rounded-lg text-[11px] font-sans font-bold flex items-center gap-1.5 hover:bg-slate-50 transition-all shrink-0"
                                                >
                                                    {copiedUrl === url ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
                                                    {copiedUrl === url ? 'Copied' : 'Copy'}
                                                </button>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>

                            {/* Host Operator Token (shown only on authorized host/operator sessions) */}
                            {networkInfo.auth_token && (
                                <div className="p-4 rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/50 dark:bg-blue-950/20 space-y-3">
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-2 text-blue-900 dark:text-blue-200 font-bold text-xs">
                                            <KeyRound size={16} /> Host Operator Token:
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <code className="px-2.5 py-1 bg-white dark:bg-slate-900 border border-blue-300 dark:border-blue-700 rounded-lg text-xs font-bold font-mono text-blue-600 dark:text-blue-400">
                                                {networkInfo.auth_token}
                                            </code>
                                            <button 
                                                onClick={() => handleCopy(networkInfo.auth_token, true)} 
                                                className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1.5 transition-all"
                                            >
                                                {copiedToken ? <Check size={12} /> : <Copy size={12} />}
                                                {copiedToken ? 'Copied' : 'Copy'}
                                            </button>
                                        </div>
                                    </div>
                                    <p className="text-[11px] text-slate-600 dark:text-slate-400">
                                        Guests connect in <strong>read-only</strong> mode. To configure serial ports or shutdown from a remote teammate laptop, enter this token below.
                                    </p>
                                </div>
                            )}
                                </>
                            )}

                            {/* Remote Client Token Entry */}
                            <div className="space-y-2 border-t border-slate-200 dark:border-slate-800 pt-4">
                                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider flex items-center gap-1.5">
                                    <Lock size={14} /> Remote Operator Authorization
                                </label>
                                <div className="flex gap-2">
                                    <input 
                                        type="text" 
                                        placeholder="Enter Host Operator Token" 
                                        value={remoteTokenInput}
                                        onChange={(e) => setRemoteTokenInput(e.target.value)}
                                        className="flex-1 p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono outline-none focus:border-blue-500"
                                    />
                                    <button 
                                        onClick={handleSaveToken}
                                        className="px-4 py-2 bg-slate-800 dark:bg-slate-700 hover:bg-slate-900 text-white rounded-xl text-xs font-bold transition-all flex items-center gap-1.5"
                                    >
                                        {tokenSaved ? <Check size={14} className="text-emerald-400" /> : null}
                                        {tokenSaved ? 'Saved' : 'Save Token'}
                                    </button>
                                </div>
                            </div>
                        </div>

                        <div className="p-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 flex justify-end">
                            <button onClick={onClose} className="px-4 py-2 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-xl transition-all">
                                Close
                            </button>
                        </div>
                    </>
                )}

                {/* 3. STARTUP SELF-CHECK MODAL */}
                {activeModal === 'self_check' && (
                    <>
                        <div className="p-5 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center bg-slate-50 dark:bg-slate-900/60">
                            <div className="flex items-center gap-2.5">
                                <CheckCircle2 className="text-blue-600 dark:text-blue-400" size={20} />
                                <h2 className="text-base font-bold text-slate-900 dark:text-white">Launch Site Readiness Self-Check</h2>
                            </div>
                            <button onClick={loadSelfCheckData} disabled={selfCheckLoading} className="p-1.5 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg text-slate-500 transition-colors" title="Re-run check">
                                <RefreshCw size={16} className={selfCheckLoading ? "animate-spin" : ""} />
                            </button>
                        </div>

                        <div className="p-6 overflow-y-auto space-y-4">
                            {selfCheckLoading && !selfCheck && (
                                <div className="p-8 flex flex-col items-center justify-center gap-3 text-slate-500">
                                    <RefreshCw size={24} className="animate-spin text-blue-500" />
                                    <span className="text-xs font-bold uppercase tracking-wider">Running launch site diagnostics...</span>
                                </div>
                            )}

                            {!selfCheck && !selfCheckLoading && (
                                <div className="p-4 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 flex items-center gap-3">
                                    <AlertTriangle size={24} className="text-amber-600 dark:text-amber-400 shrink-0" />
                                    <div>
                                        <div className="font-bold text-sm">GROUND STATION DAEMON DISCONNECTED</div>
                                        <div className="text-xs opacity-80 mt-1">
                                            Unable to query background telemetry daemon. If you are developing locally, run the executable with <code className="font-mono bg-black/10 dark:bg-black/30 px-1 py-0.5 rounded text-[11px]">./daemon/target/release/daemon</code> or visit <a href="http://localhost:3001" className="underline font-bold text-blue-600 dark:text-blue-400">http://localhost:3001</a>.
                                        </div>
                                    </div>
                                </div>
                            )}

                            {/* Overall Status (when selfCheck is available) */}
                            {selfCheck && (
                                <div className={`p-4 rounded-xl border flex items-center gap-3 ${selfCheck.all_ok ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300' : 'bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300'}`}>
                                    {selfCheck.all_ok ? <CheckCircle2 size={24} className="text-emerald-600 dark:text-emerald-400 shrink-0" /> : <AlertTriangle size={24} className="text-amber-600 dark:text-amber-400 shrink-0" />}
                                    <div>
                                        <div className="font-bold text-sm">
                                            {selfCheck.all_ok ? 'ALL SYSTEMS GO — FIELD READY' : 'SYSTEM CHECK: ATTENTION REQUIRED'}
                                        </div>
                                        <div className="text-xs opacity-80 mt-0.5">
                                            {selfCheck.all_ok ? 'All launch subsystems verified operational' : 'Review subsystem warnings below prior to launch'}
                                        </div>
                                    </div>
                                </div>
                            )}

                            {/* Subsystem checklist items (only when selfCheck is loaded) */}
                            {selfCheck && (
                                <div className="space-y-3 pt-2">
                                {/* Radio Serial */}
                                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 flex items-center justify-between">
                                    <div className="flex items-center gap-3">
                                        <Radio size={18} className="text-slate-500" />
                                        <div>
                                            <div className="text-xs font-bold text-slate-900 dark:text-white">Telemetry Transceiver</div>
                                            <div className="text-[11px] text-slate-500">
                                                {selfCheck?.serial_connected ? `Connected to ${selfCheck.serial_port}` : 'Transceiver not connected'}
                                            </div>
                                        </div>
                                    </div>
                                    <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold ${selfCheck?.serial_connected ? 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300' : 'bg-amber-100 dark:bg-amber-900/60 text-amber-700 dark:text-amber-300'}`}>
                                        {selfCheck?.serial_connected ? 'CONNECTED' : 'STANDBY'}
                                    </span>
                                </div>

                                {/* Free Disk Space */}
                                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 flex items-center justify-between">
                                    <div className="flex items-center gap-3">
                                        <HardDrive size={18} className="text-slate-500" />
                                        <div>
                                            <div className="text-xs font-bold text-slate-900 dark:text-white">Disk Storage</div>
                                            <div className="text-[11px] text-slate-500">
                                                {selfCheck ? `${(selfCheck.disk_space_mb / 1024).toFixed(1)} GB Available` : 'Checking...'}
                                            </div>
                                        </div>
                                    </div>
                                    <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold ${selfCheck?.low_disk_warning ? 'bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300' : 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300'}`}>
                                        {selfCheck?.low_disk_warning ? 'LOW DISK (< 1GB)' : 'SUFFICIENT'}
                                    </span>
                                </div>

                                {/* SQLite Database */}
                                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 flex items-center justify-between">
                                    <div className="flex items-center gap-3">
                                        <Database size={18} className="text-slate-500" />
                                        <div>
                                            <div className="text-xs font-bold text-slate-900 dark:text-white">SQLite Database & WAL</div>
                                            <div className="text-[11px] text-slate-500">
                                                {selfCheck?.db_writable ? 'Warm storage active and writable' : 'Database write failure'}
                                            </div>
                                        </div>
                                    </div>
                                    <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold ${selfCheck?.db_writable ? 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300' : 'bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300'}`}>
                                        {selfCheck?.db_writable ? 'WRITABLE' : 'ERROR'}
                                    </span>
                                </div>

                                {/* Host Clock */}
                                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 flex items-center justify-between">
                                    <div className="flex items-center gap-3">
                                        <Clock size={18} className="text-slate-500" />
                                        <div>
                                            <div className="text-xs font-bold text-slate-900 dark:text-white">Host System Clock</div>
                                            <div className="text-[11px] text-slate-500">
                                                {selfCheck?.clock_synced ? 'Monotonic epoch established' : 'Clock error'}
                                            </div>
                                        </div>
                                    </div>
                                    <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold ${selfCheck?.clock_synced ? 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300' : 'bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300'}`}>
                                        {selfCheck?.clock_synced ? 'SYNCHRONIZED' : 'ERROR'}
                                    </span>
                                </div>

                                {/* Teammates / Clients */}
                                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 flex items-center justify-between">
                                    <div className="flex items-center gap-3">
                                        <Users size={18} className="text-slate-500" />
                                        <div>
                                            <div className="text-xs font-bold text-slate-900 dark:text-white">Active Teammate Clients</div>
                                            <div className="text-[11px] text-slate-500">
                                                {selfCheck ? `${selfCheck.connected_clients} active streaming connections` : '...'}
                                            </div>
                                        </div>
                                    </div>
                                    <span className="px-2.5 py-1 rounded-full text-[10px] font-bold bg-blue-100 dark:bg-blue-900/60 text-blue-700 dark:text-blue-300">
                                        {selfCheck?.connected_clients ?? 0} ACTIVE
                                    </span>
                                </div>
                            </div>
                        )}
                        </div>

                        <div className="p-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 flex justify-end">
                            <button onClick={onClose} className="px-4 py-2 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-xl transition-all">
                                Close
                            </button>
                        </div>
                    </>
                )}

                {/* 4. SHUTDOWN / QUIT MODAL */}
                {activeModal === 'shutdown' && (
                    <>
                        <div className="p-5 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center bg-slate-50 dark:bg-slate-900/60">
                            <div className="flex items-center gap-2.5">
                                <Power className="text-red-600" size={20} />
                                <h2 className="text-base font-bold text-slate-900 dark:text-white">Graceful Shutdown</h2>
                            </div>
                        </div>

                        <div className="p-6 overflow-y-auto space-y-4">
                            {shutdownComplete ? (
                                <div className="p-6 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-center space-y-3">
                                    <CheckCircle2 size={36} className="text-emerald-500 mx-auto" />
                                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">TMIT Has Shut Down Gracefully</h3>
                                    <p className="text-xs text-slate-600 dark:text-slate-400">
                                        Raw session logs have been finalized, SQLite WAL flushed and checkpoints synced to disk. You may now safely close this browser window.
                                    </p>
                                </div>
                            ) : (
                                <div className="space-y-4">
                                    <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 flex items-start gap-3">
                                        <AlertTriangle size={20} className="shrink-0 mt-0.5 text-amber-600" />
                                        <div className="text-xs space-y-1">
                                            <div className="font-bold">Confirm Application Exit</div>
                                            <div>
                                                Shutting down will stop live telemetry acquisition, flush the raw binary session log, commit SQLite WAL journals to disk, and terminate the background server.
                                            </div>
                                        </div>
                                    </div>
                                    <p className="text-xs text-slate-600 dark:text-slate-400">
                                        All flight telemetry recorded up to this second will be permanently preserved in the <code className="font-mono text-blue-600 dark:text-blue-400">sessions/</code> directory.
                                    </p>
                                </div>
                            )}
                        </div>

                        <div className="p-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 flex justify-end gap-3">
                            {shutdownComplete ? (
                                <button onClick={() => window.close()} className="px-4 py-2 text-xs font-bold bg-slate-800 text-white rounded-xl hover:bg-black transition-all">
                                    Close Window
                                </button>
                            ) : (
                                <>
                                    <button onClick={onClose} disabled={shuttingDown} className="px-4 py-2 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-xl transition-all">
                                        Cancel
                                    </button>
                                    <button onClick={handleShutdown} disabled={shuttingDown} className="px-4 py-2 text-xs font-bold bg-red-600 hover:bg-red-700 text-white rounded-xl transition-all shadow-sm flex items-center gap-2">
                                        <Power size={14} /> {shuttingDown ? 'Shutting down...' : 'Shut Down TMIT'}
                                    </button>
                                </>
                            )}
                        </div>
                    </>
                )}

            </div>
        </div>
    );
}
