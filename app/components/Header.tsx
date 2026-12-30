"use client";
import { ReactNode, useState, useEffect } from 'react';
import Image from 'next/image';
import { Maximize, Minimize, Radio, Wifi, ShieldCheck, Power, Sun, Moon, Download } from 'lucide-react';
import FieldModals from './FieldModals';
import ReleasesModal from './ReleasesModal';
import { APP_VERSION, tmitFetch } from '../utils/api';
import { useTelemetrySource } from '../sources/SourceContext';

interface Props {
    actions?: ReactNode; 
    isDark?: boolean;
    toggleTheme?: () => void;
    activeTab: string;
    onTabChange: (tab: string) => void;
}

export default function Header({ actions, isDark, toggleTheme, activeTab, onTabChange }: Props) {
    const { sourceType, isDaemonAvailable, daemonVersion } = useTelemetrySource();
    const getTabClass = (tabName: string) => {
        const isActive = activeTab === tabName;
        return `px-4 py-1.5 text-xs font-bold rounded-md transition-all ${
            isActive 
            ? "bg-white dark:bg-slate-700 text-blue-600 shadow-sm dark:shadow-none" 
            : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
        }`;
    };

    const [isFullscreen, setIsFullscreen] = useState(false);
    const [activeFieldModal, setActiveFieldModal] = useState<'serial' | 'network' | 'self_check' | 'shutdown' | null>(null);
    const [showReleasesModal, setShowReleasesModal] = useState(false);
    const [serialStatus, setSerialStatus] = useState<{ connected: boolean; port: string | null }>({ connected: false, port: null });
    const [isHealthy, setIsHealthy] = useState<boolean | null>(null);
    const hasVersionMismatch = Boolean(daemonVersion && daemonVersion !== APP_VERSION);

    useEffect(() => {
        const handleFullscreenChange = () => {
            setIsFullscreen(!!document.fullscreenElement);
        };
        document.addEventListener('fullscreenchange', handleFullscreenChange);
        return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
    }, []);

    useEffect(() => {
        if (sourceType !== 'daemon') return;
        let mounted = true;
        const fetchStatus = async () => {
            try {
                const [sRes, cRes] = await Promise.all([
                    tmitFetch('/api/serial/status'),
                    tmitFetch('/api/self_check')
                ]);
                if (sRes.ok && mounted) {
                    const s = await sRes.json();
                    setSerialStatus({ connected: s.connected, port: s.port_name });
                }
                if (cRes.ok && mounted) {
                    const c = await cRes.json();
                    setIsHealthy(c.all_ok);
                }
            } catch {
                // Background daemon not running or offline
            }
        };

        fetchStatus();
        const interval = setInterval(fetchStatus, 4000);
        return () => {
            mounted = false;
            clearInterval(interval);
        };
    }, [sourceType]);

    const toggleFullscreen = () => {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen().catch(err => {
                console.error(`Error attempting to enable fullscreen: ${err.message}`);
            });
        } else {
            if (document.exitFullscreen) {
                document.exitFullscreen();
            }
        }
    };

    return (
        <>
            <header className="h-20 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 grid grid-cols-[1.5fr_auto_1.5fr] items-center px-6 shrink-0 transition-colors duration-300">
                
                {/* LEFT: Logo & Brand */}
                <div className="flex items-center gap-3 overflow-hidden">
                    
                    {/* 1. SYMBOL LOGO */}
                    <div className="relative w-10 h-10 shrink-0">
                        <Image 
                            src={isDark ? "/logo-symbol-white.png" : "/logo-symbol-black.png"} 
                            alt="TMIT Symbol"
                            fill
                            className="object-contain" 
                            priority 
                        />
                    </div>
                    
                    {/* 2. TEXT LOGO */}
                    <div className="hidden lg:flex flex-col justify-center shrink-0">
                        <div className="relative w-32 h-6">
                            <Image 
                                src={isDark ? "/logo-text-white.png" : "/logo-text-black.png"} 
                                alt="TMIT Ground Station"
                                fill
                                className="object-contain object-left" 
                                priority 
                            />
                        </div>
                    </div>
                    
                </div>

                {/* CENTER: Navigation (Pinned) */}
                <div className="flex items-center bg-slate-100 dark:bg-slate-800 p-1 rounded-lg justify-self-center transition-colors">
                    <button onClick={() => onTabChange('FLIGHT')} className={getTabClass('FLIGHT')}>FLIGHT</button>
                    <button onClick={() => onTabChange('MOTOR')} className={getTabClass('MOTOR')}>MOTOR</button>
                    <button onClick={() => onTabChange('ANALYZE')} className={getTabClass('ANALYZE')}>ANALYZE</button>
                    <button onClick={() => onTabChange('GPS')} className={getTabClass('GPS')}>GPS</button>
                </div>

                {/* RIGHT: Dynamic Actions & Field Controls */}
                <div className="flex items-center gap-3 justify-self-end">
                    
                    {/* FIELD OPS BUTTON CLUSTER (Flight Mode + Daemon Connected) */}
                    {activeTab === 'FLIGHT' && isDaemonAvailable && (
                        <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800/80 p-1 rounded-xl border border-slate-200/80 dark:border-slate-700/80 shadow-sm">
                            {/* Radio Port */}
                            <button 
                                onClick={() => setActiveFieldModal('serial')}
                                className={`px-2.5 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all ${
                                    serialStatus.connected 
                                        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/25' 
                                        : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 hover:bg-white/60 dark:hover:bg-slate-700/50'
                                }`}
                                title="Telemetry Radio Hardware Port"
                            >
                                <Radio size={13} className={serialStatus.connected ? "text-emerald-500 animate-pulse" : ""} />
                                <span className="font-mono text-[11px]">{serialStatus.connected ? (serialStatus.port || 'CONNECTED') : 'NO RADIO'}</span>
                            </button>

                            {/* Teammates QR / Hotspot */}
                            <button 
                                onClick={() => setActiveFieldModal('network')}
                                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 hover:bg-white/60 dark:hover:bg-slate-700/50 transition-all"
                                title="Share Telemetry with Teammates (Wi-Fi / Hotspot QR Code)"
                            >
                                <Wifi size={14} />
                            </button>

                            {/* Startup Self Check */}
                            <button 
                                onClick={() => setActiveFieldModal('self_check')}
                                className={`px-2 py-1 rounded-lg text-[10px] font-bold uppercase tracking-wider flex items-center gap-1 transition-all ${
                                    isHealthy === true 
                                        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/25' 
                                        : isHealthy === false 
                                        ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25' 
                                        : 'text-slate-500 hover:bg-white/60 dark:hover:bg-slate-700/50'
                                }`}
                                title="Field Readiness Self-Check"
                            >
                                <ShieldCheck size={13} />
                                <span>{isHealthy === true ? 'READY' : isHealthy === false ? 'CHECK' : 'CHECK'}</span>
                            </button>

                            {/* Graceful Quit */}
                            <button 
                                onClick={() => setActiveFieldModal('shutdown')}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 transition-all"
                                title="Graceful Shutdown (Flushes logs and WAL to disk)"
                            >
                                <Power size={13} />
                            </button>
                        </div>
                    )}

                    {/* WEB MODE + VERSION / RELEASES BUTTON */}
                    <button
                        onClick={() => setShowReleasesModal(true)}
                        className={`px-2.5 py-1.5 rounded-lg border text-[10px] font-mono font-bold flex items-center gap-1.5 transition-all ${
                            hasVersionMismatch
                                ? 'bg-amber-500/10 border-amber-500/30 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20'
                                : 'bg-slate-100 dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                        }`}
                        title={
                            isDaemonAvailable
                                ? 'Versions & Desktop Releases'
                                : 'Running in Web Mode (no local daemon). Click to download the desktop binary.'
                        }
                    >
                        <Download size={12} />
                        <span>{!isDaemonAvailable && activeTab === 'FLIGHT' ? `WEB · v${APP_VERSION}` : `v${APP_VERSION}`}</span>
                        {hasVersionMismatch && <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />}
                    </button>

                    {/* Page Actions (CONNECT, PRESETS, CSV, etc.) */}
                    <div className="flex items-center gap-2">{actions}</div>

                    {toggleTheme && (
                        <>
                            <div className="h-6 w-[1px] bg-slate-200 dark:bg-slate-700 transition-colors"></div>
                            <button onClick={toggleFullscreen} className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 transition-all" title="Toggle Fullscreen">
                                {isFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
                            </button>
                            <button onClick={toggleTheme} className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 transition-all" title="Toggle Theme" aria-label="Toggle Theme">
                                {isDark ? <Sun size={16} /> : <Moon size={16} />}
                            </button>
                        </>
                    )}
                </div>
            </header>

            {/* FIELD OPS MODALS */}
            <FieldModals 
                activeModal={activeFieldModal} 
                onClose={() => setActiveFieldModal(null)} 
            />

            {/* RELEASES & VERSIONS MODAL */}
            <ReleasesModal
                isOpen={showReleasesModal}
                onClose={() => setShowReleasesModal(false)}
                isDaemonAvailable={isDaemonAvailable}
                daemonVersion={daemonVersion}
            />
        </>
    );
}