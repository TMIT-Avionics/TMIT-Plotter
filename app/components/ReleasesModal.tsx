"use client";
import React, { useState, useEffect, useCallback } from 'react';
import {
    Download,
    ExternalLink,
    RefreshCw,
    AlertTriangle,
    CheckCircle2,
    Tag,
    HardDrive,
    Globe,
} from 'lucide-react';
import { APP_VERSION, GITHUB_REPO, GITHUB_RELEASES_URL } from '../utils/api';

interface GitHubAsset {
    id: number;
    name: string;
    size: number;
    browser_download_url: string;
}

interface GitHubRelease {
    id: number;
    tag_name: string;
    name: string;
    published_at: string;
    prerelease: boolean;
    html_url: string;
    body: string | null;
    assets: GitHubAsset[];
}

interface ReleasesModalProps {
    isOpen: boolean;
    onClose: () => void;
    isDaemonAvailable: boolean;
    daemonVersion: string | null;
}

type PlatformKey = 'windows-x86_64' | 'macos-arm64' | 'macos-x86_64' | 'macos-any' | 'linux-x86_64' | null;

function detectPlatformFallback(): PlatformKey {
    if (typeof navigator === 'undefined') return null;
    const ua = navigator.userAgent.toLowerCase();
    const platform = (navigator.platform || '').toLowerCase();
    if (ua.includes('win') || platform.includes('win')) return 'windows-x86_64';
    if (ua.includes('mac') || platform.includes('mac')) {
        if (ua.includes('arm64') || ua.includes('aarch64')) return 'macos-arm64';
        // Browsers often mask Mac CPU architecture; avoid guessing the wrong binary.
        return 'macos-any';
    }
    if (ua.includes('linux') || platform.includes('linux')) return 'linux-x86_64';
    return null;
}

async function detectPlatformAccurate(): Promise<PlatformKey> {
    const fallback = detectPlatformFallback();
    if (fallback !== 'macos-any') return fallback;
    try {
        const uad = (navigator as Navigator & {
            userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }> };
        }).userAgentData;
        const hints = await uad?.getHighEntropyValues?.(['architecture']);
        const arch = hints?.architecture?.toLowerCase() || '';
        if (arch.includes('arm')) return 'macos-arm64';
        if (arch.includes('x86')) return 'macos-x86_64';
    } catch {
        // Ignore browsers without Client Hints support
    }
    return 'macos-any';
}

function formatBytes(bytes: number): string {
    if (!bytes || bytes <= 0) return '--';
    const mb = bytes / (1024 * 1024);
    return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

function getPlatformLabel(assetName: string): string {
    if (assetName.includes('windows-x86_64')) return 'Windows x64 (.exe)';
    if (assetName.includes('macos-arm64')) return 'macOS Apple Silicon';
    if (assetName.includes('macos-x86_64')) return 'macOS Intel';
    if (assetName.includes('linux-x86_64')) return 'Linux x64';
    if (assetName === 'SHA256SUMS.txt') return 'SHA-256 Checksums';
    return assetName;
}

// Module-level cache prevents redundant unauthenticated GitHub API requests
let cachedReleases: GitHubRelease[] | null = null;

export default function ReleasesModal({
    isOpen,
    onClose,
    isDaemonAvailable,
    daemonVersion,
}: ReleasesModalProps) {
    const [releases, setReleases] = useState<GitHubRelease[]>(cachedReleases || []);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [detectedPlatform, setDetectedPlatform] = useState<PlatformKey>(null);

    useEffect(() => {
        let active = true;
        detectPlatformAccurate().then((p) => {
            if (active) setDetectedPlatform(p);
        });
        return () => { active = false; };
    }, []);

    const fetchReleases = useCallback(async (force: boolean = false) => {
        if (!force && cachedReleases) {
            setReleases(cachedReleases);
            return;
        }
        setLoading(true);
        setError(null);
        try {
            const res = await fetch(
                `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=10`,
                { headers: { Accept: 'application/vnd.github+json' } }
            );
            if (!res.ok) {
                throw new Error(`GitHub API returned HTTP ${res.status}`);
            }
            const data: GitHubRelease[] = await res.json();
            cachedReleases = data;
            setReleases(data);
        } catch (err: any) {
            setError(err?.message || 'Unable to load releases (offline or rate-limited).');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (isOpen) {
            fetchReleases(false);
        }
    }, [isOpen, fetchReleases]);

    if (!isOpen) return null;

    const latestRelease = releases.find(r => !r.prerelease) || releases[0] || null;
    const hasVersionMismatch = Boolean(daemonVersion && daemonVersion !== APP_VERSION);
    const latestTagStripped = latestRelease ? latestRelease.tag_name.replace(/^v/, '') : null;
    const recommendedAssets = latestRelease && detectedPlatform
        ? detectedPlatform === 'macos-any'
            ? latestRelease.assets.filter(a => a.name.includes('macos-arm64') || a.name.includes('macos-x86_64'))
            : latestRelease.assets.filter(a => a.name.includes(detectedPlatform))
        : [];

    return (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-slate-950/70 backdrop-blur-md p-4">
            <div className="bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[90vh]">
                {/* Header */}
                <div className="p-5 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center bg-slate-50 dark:bg-slate-900/60">
                    <div className="flex items-center gap-2.5">
                        <Tag className="text-blue-600 dark:text-blue-400" size={20} />
                        <div>
                            <h2 className="text-base font-bold text-slate-900 dark:text-white leading-tight">
                                Versions &amp; Desktop Releases
                            </h2>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                Download standalone ground-station binaries for offline launch-site use
                            </p>
                        </div>
                    </div>
                    <button
                        onClick={() => fetchReleases(true)}
                        disabled={loading}
                        className="p-1.5 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg text-slate-500 transition-colors"
                        title="Refresh releases from GitHub"
                    >
                        <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                    </button>
                </div>

                <div className="p-6 overflow-y-auto space-y-5">
                    {/* Active Runtime Summary */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 flex items-center justify-between">
                            <div className="flex items-center gap-2.5">
                                <Globe size={16} className="text-blue-500" />
                                <div>
                                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                                        Web Console
                                    </div>
                                    <div className="text-sm font-mono font-bold text-slate-900 dark:text-white">
                                        v{APP_VERSION}
                                    </div>
                                </div>
                            </div>
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-500/10 text-blue-600 dark:text-blue-400">
                                {isDaemonAvailable ? 'EMBEDDED / DEV' : 'WEB MODE'}
                            </span>
                        </div>

                        <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 flex items-center justify-between">
                            <div className="flex items-center gap-2.5">
                                <HardDrive size={16} className={isDaemonAvailable ? 'text-emerald-500' : 'text-slate-400'} />
                                <div>
                                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                                        Local Daemon
                                    </div>
                                    <div className="text-sm font-mono font-bold text-slate-900 dark:text-white">
                                        {isDaemonAvailable ? `v${daemonVersion || 'unknown'}` : 'Not Connected'}
                                    </div>
                                </div>
                            </div>
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                isDaemonAvailable
                                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                    : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'
                            }`}>
                                {isDaemonAvailable ? 'ONLINE' : 'BROWSER ONLY'}
                            </span>
                        </div>
                    </div>

                    {/* Version Mismatch Warning */}
                    {hasVersionMismatch && (
                        <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 flex items-start gap-2.5 text-xs">
                            <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                            <span>
                                Web Console (<code className="font-mono">v{APP_VERSION}</code>) and Local Daemon (<code className="font-mono">v{daemonVersion}</code>) versions differ. Rebuild or download the matching release binary for full compatibility.
                            </span>
                        </div>
                    )}

                    {/* Web Mode Capability Note */}
                    {!isDaemonAvailable && (
                        <div className="p-3.5 rounded-xl bg-slate-100 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                            <strong>Web Mode</strong> runs CSV analysis, motor plots, GPS view, simulation, and Chromium Web Serial directly in the browser. For <strong>QR/LAN hotspot sharing</strong>, <strong>SQLite history</strong>, <strong>raw .bin logging</strong>, and <strong>offline launch-site operation</strong>, run the native executable below.
                        </div>
                    )}

                    {/* Recommended Latest Download */}
                    {recommendedAssets.length > 0 && latestRelease && (
                        <div className="p-4 rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/50 dark:bg-blue-950/20 flex flex-col gap-3">
                            <div>
                                <div className="flex items-center gap-2 text-xs font-bold text-blue-900 dark:text-blue-200">
                                    <CheckCircle2 size={14} className="text-blue-600 dark:text-blue-400" />
                                    Latest Release: <span className="font-mono">{latestRelease.tag_name}</span>
                                </div>
                                <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                                    {recommendedAssets.length === 1
                                        ? `Recommended: ${getPlatformLabel(recommendedAssets[0].name)} (${formatBytes(recommendedAssets[0].size)})`
                                        : 'Choose your Mac chip (Apple Menu → About This Mac → Chip / Processor):'}
                                </div>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                {recommendedAssets.map((asset) => (
                                    <a
                                        key={asset.id}
                                        href={asset.browser_download_url}
                                        className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors shadow-sm shrink-0"
                                    >
                                        <Download size={14} /> {recommendedAssets.length === 1 ? 'Download' : getPlatformLabel(asset.name)}
                                    </a>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Release List */}
                    <div className="space-y-2.5">
                        <div className="flex items-center justify-between">
                            <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                                Release History
                            </span>
                            {latestTagStripped && latestTagStripped !== APP_VERSION && (
                                <span className="text-[10px] font-mono text-amber-600 dark:text-amber-400 font-semibold">
                                    Latest tag: v{latestTagStripped}
                                </span>
                            )}
                        </div>

                        {loading && releases.length === 0 && (
                            <div className="p-6 text-center text-xs text-slate-500 flex flex-col items-center gap-2">
                                <RefreshCw size={18} className="animate-spin text-blue-500" />
                                Loading releases from GitHub...
                            </div>
                        )}

                        {error && (
                            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 text-xs text-slate-600 dark:text-slate-400 flex items-start justify-between gap-3">
                                <span>{error}</span>
                                <a
                                    href={GITHUB_RELEASES_URL}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-blue-600 dark:text-blue-400 font-bold flex items-center gap-1 shrink-0 hover:underline"
                                >
                                    GitHub <ExternalLink size={12} />
                                </a>
                            </div>
                        )}

                        {!loading && !error && releases.length === 0 && (
                            <div className="p-5 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-center text-xs text-slate-500 space-y-2">
                                <p>No tagged GitHub Releases have been published yet.</p>
                                <p className="font-mono text-[11px] text-slate-400">
                                    ./scripts/bump_version.sh 0.1.0 &amp;&amp; git tag v0.1.0 &amp;&amp; git push origin main --tags
                                </p>
                            </div>
                        )}

                        {releases.map((rel) => (
                            <div
                                key={rel.id}
                                className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-2.5"
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                        <span className="font-mono font-bold text-xs text-slate-900 dark:text-white">
                                            {rel.tag_name}
                                        </span>
                                        {rel.id === latestRelease?.id && (
                                            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                                                Latest
                                            </span>
                                        )}
                                        <span className="text-[11px] text-slate-500">
                                            {new Date(rel.published_at).toLocaleDateString()}
                                        </span>
                                    </div>
                                    <a
                                        href={rel.html_url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1"
                                    >
                                        Notes <ExternalLink size={11} />
                                    </a>
                                </div>
                                {rel.assets.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5">
                                        {rel.assets.map((asset) => (
                                            <a
                                                key={asset.id}
                                                href={asset.browser_download_url}
                                                className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:border-blue-400 text-[11px] font-medium text-slate-700 dark:text-slate-200 flex items-center gap-1.5 transition-colors"
                                            >
                                                <Download size={11} />
                                                <span>{getPlatformLabel(asset.name)}</span>
                                                <span className="text-[10px] text-slate-400 font-mono">
                                                    {formatBytes(asset.size)}
                                                </span>
                                            </a>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                </div>

                {/* Code Signing Attribution */}
                <p className="px-6 pb-3 text-[11px] text-slate-500 dark:text-slate-400">
                    Free code signing for Windows builds is provided by{' '}
                    <a
                        href="https://signpath.io/"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-blue-600 dark:text-blue-400 hover:underline"
                    >
                        SignPath.io
                    </a>
                    , certificate by{' '}
                    <a
                        href="https://signpath.org/"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-blue-600 dark:text-blue-400 hover:underline"
                    >
                        SignPath Foundation
                    </a>
                    .
                </p>

                {/* Footer */}
                <div className="p-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 flex items-center justify-between">
                    <a
                        href={GITHUB_RELEASES_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1"
                    >
                        All releases on GitHub <ExternalLink size={12} />
                    </a>
                    <button
                        onClick={onClose}
                        className="px-4 py-2 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-xl transition-all"
                    >
                        Close
                    </button>
                </div>
            </div>
        </div>
    );
}
