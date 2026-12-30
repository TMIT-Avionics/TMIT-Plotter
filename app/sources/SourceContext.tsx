"use client";
import React, { createContext, useContext, useEffect, useState, useMemo, useRef } from 'react';
import { TelemetrySource, TelemetryStatus, SourceType } from './TelemetrySource';
import { DaemonSource } from './DaemonSource';
import { LegacySerialSource } from './LegacySerialSource';
import { CSVSource } from './CSVSource';
import { DatabaseSource } from './DatabaseSource';
import { checkDaemonHealth } from '../utils/api';

interface SourceContextValue {
    source: TelemetrySource;
    sourceType: SourceType;
    status: TelemetryStatus;
    setSourceType: (type: SourceType) => void;
    isDaemonAvailable: boolean;
    daemonVersion: string | null;
    daemonSource: DaemonSource;
    legacySource: LegacySerialSource;
    csvSource: CSVSource;
    databaseSource: DatabaseSource;
}

const SourceContext = createContext<SourceContextValue | null>(null);

export function TelemetrySourceProvider({ children }: { children: React.ReactNode }) {
    // Singletons for concrete sources
    const daemonSourceRef = useRef<DaemonSource | null>(null);
    if (!daemonSourceRef.current) {
        daemonSourceRef.current = new DaemonSource();
    }
    const daemonSource = daemonSourceRef.current;

    const legacySourceRef = useRef<LegacySerialSource | null>(null);
    if (!legacySourceRef.current) {
        legacySourceRef.current = new LegacySerialSource();
    }
    const legacySource = legacySourceRef.current;

    const csvSourceRef = useRef<CSVSource | null>(null);
    if (!csvSourceRef.current) {
        csvSourceRef.current = new CSVSource();
    }
    const csvSource = csvSourceRef.current;

    const databaseSourceRef = useRef<DatabaseSource | null>(null);
    if (!databaseSourceRef.current) {
        databaseSourceRef.current = new DatabaseSource();
    }
    const databaseSource = databaseSourceRef.current;

    // Default to legacy_serial unless overridden by query parameter
    const [sourceType, setSourceType] = useState<SourceType>('legacy_serial');
    const [isDaemonAvailable, setIsDaemonAvailable] = useState(false);
    const [daemonVersion, setDaemonVersion] = useState<string | null>(null);

    useEffect(() => {
        if (typeof window === 'undefined') return;
        let cancelled = false;
        const params = new URLSearchParams(window.location.search);
        const requestedSource = params.get('source');

        if (requestedSource === 'daemon') {
            setSourceType('daemon');
            daemonSource.connect().catch(console.error);
        } else if (requestedSource === 'database') {
            setSourceType('database');
            databaseSource.connect().catch(console.error);
        } else if (requestedSource === 'csv') {
            setSourceType('csv');
        } else if (requestedSource === 'legacy_serial') {
            setSourceType('legacy_serial');
        }

        checkDaemonHealth().then((health) => {
            if (cancelled) return;
            setIsDaemonAvailable(health.available);
            setDaemonVersion(health.version);
            if (!requestedSource && health.available) {
                setSourceType('daemon');
                daemonSource.connect().catch(console.error);
            }
        });

        return () => {
            cancelled = true;
        };
    }, [daemonSource, databaseSource]);

    const activeSource = useMemo(() => {
        switch (sourceType) {
            case 'daemon':
                return daemonSource;
            case 'database':
                return databaseSource;
            case 'csv':
                return csvSource;
            case 'legacy_serial':
            default:
                return legacySource;
        }
    }, [sourceType, daemonSource, databaseSource, legacySource, csvSource]);

    const [status, setStatus] = useState<TelemetryStatus>(activeSource.status);

    useEffect(() => {
        const unsub = activeSource.onStatusChange((newStatus) => {
            setStatus(newStatus);
        });
        return () => unsub();
    }, [activeSource]);

    const contextValue = useMemo(() => ({
        source: activeSource,
        sourceType,
        status,
        setSourceType: (type: SourceType) => {
            if (type !== sourceType) {
                // If switching to daemon or database, initiate connect
                if (type === 'daemon') {
                    daemonSource.connect().catch(console.error);
                } else if (type === 'database') {
                    databaseSource.connect().catch(console.error);
                }
                setSourceType(type);
            }
        },
        isDaemonAvailable,
        daemonVersion,
        daemonSource,
        legacySource,
        csvSource,
        databaseSource
    }), [activeSource, sourceType, status, isDaemonAvailable, daemonVersion, daemonSource, legacySource, csvSource, databaseSource]);

    return (
        <SourceContext.Provider value={contextValue}>
            {children}
        </SourceContext.Provider>
    );
}

export function useTelemetrySource() {
    const ctx = useContext(SourceContext);
    if (!ctx) {
        throw new Error('useTelemetrySource must be used within a TelemetrySourceProvider');
    }
    return ctx;
}
