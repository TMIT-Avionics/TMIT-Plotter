"use client";
import React, { useEffect, useRef } from 'react';
import uPlot from 'uplot';
import "uplot/dist/uPlot.min.css";

import { TelemetrySource } from '../sources/TelemetrySource';

interface UPlotChartProps {
    data: uPlot.AlignedData;
    options: uPlot.Options;
    source?: TelemetrySource;
    channelIndices?: number[];
    sharedHoverTime?: number | null;
}

export default function UPlotChart({ data, options, source, channelIndices, sharedHoverTime }: UPlotChartProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const uPlotInst = useRef<uPlot | null>(null);
    const channelIndicesRef = useRef(channelIndices);
    channelIndicesRef.current = channelIndices;

    // 1. Initialize Chart
    useEffect(() => {
        if (!containerRef.current) return;

        // Create chart
        // We pass the container, but we will handle sizing via Observer
        const instance = new uPlot(options, data, containerRef.current);
        uPlotInst.current = instance;

        // 2. Setup Resize Observer
        const observer = new ResizeObserver((entries) => {
            if (!uPlotInst.current) return;
            for (let entry of entries) {
                const { width, height } = entry.contentRect;
                // Only resize if dimensions are valid to prevent 0x0 crash
                if (width > 0 && height > 0) {
                    uPlotInst.current.setSize({ width, height });
                }
            }
        });

        observer.observe(containerRef.current);

        return () => {
            observer.disconnect();
            instance.destroy();
            uPlotInst.current = null;
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [options]); 

    const dataRef = useRef(data);
    dataRef.current = data;

    // 3. Fast Data Updates via Props (fallback when no TelemetrySource is provided)
    useEffect(() => {
        if (uPlotInst.current && !source) {
            uPlotInst.current.setData(data);
        }
    }, [data, source]);

    // 4. Zero-copy rAF draw hook when TelemetrySource is provided
    useEffect(() => {
        if (!source) return;
        const unsub = source.onRender(() => {
            if (!uPlotInst.current) return;
            const aligned = source.getAlignedData();
            const indices = channelIndicesRef.current;
            if (indices && indices.length > 0) {
                const sliced = indices.map(idx => (idx !== undefined && aligned[idx]) ? aligned[idx] : []);
                uPlotInst.current.setData(sliced as uPlot.AlignedData);
            } else {
                uPlotInst.current.setData(aligned);
            }
        });
        return () => unsub();
    }, [source]);

    // 5. Shared Cursor Synchronization (e.g. from 3D map hover)
    useEffect(() => {
        if (!uPlotInst.current) return;
        if (typeof sharedHoverTime === 'number' && !isNaN(sharedHoverTime)) {
            const left = uPlotInst.current.valToPos(sharedHoverTime, 'x');
            if (left >= 0 && left <= (uPlotInst.current.bbox?.width || 1000)) {
                uPlotInst.current.setCursor({ left, top: 10 });
            }
        } else {
            uPlotInst.current.setCursor({ left: -10, top: -10 });
        }
    }, [sharedHoverTime]);

    return (
        // ABSOLUTE POSITIONING FIX:
        // 'absolute inset-0' takes this div out of the layout flow.
        // It will perfectly fill the parent 'relative' container without pushing it.
        <div ref={containerRef} className="absolute inset-0 w-full h-full" />
    );
}