"use client";
import React from 'react';
import { RefreshCw, Box } from 'lucide-react';

interface WebGL3DRecoveryProps {
    errorMessage?: string | null;
    onRetry: () => void;
}

/**
 * Shown only when the browser's WebGL2 context fails to initialize so the UI
 * stays in strict 3D mode (no 2D fallback) while offering an immediate 3D retry.
 */
export default function WebGL3DRecovery({ errorMessage, onRetry }: WebGL3DRecoveryProps) {
    return (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-slate-950/95 text-slate-200 p-6 text-center space-y-3">
            <Box size={28} className="text-amber-400" />
            <p className="font-bold text-sm tracking-wide uppercase text-amber-400">
                3D WebGL2 Context Unavailable
            </p>
            <p className="text-xs text-slate-400 max-w-md leading-relaxed">
                {errorMessage || 'The browser could not allocate a WebGL2 3D rendering context.'}{' '}
                Enable hardware acceleration in your browser settings, close unused 3D/WebGL tabs,
                or restart the browser if the GPU process was reset.
            </p>
            <button
                onClick={onRetry}
                className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-mono font-bold flex items-center gap-1.5 transition shadow cursor-pointer"
            >
                <RefreshCw size={12} /> RETRY 3D WEBGL
            </button>
        </div>
    );
}
