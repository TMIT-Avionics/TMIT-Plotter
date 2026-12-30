import { useState, useEffect, useCallback } from 'react';
import { DetachedItem, LAYOUT_PRESETS } from '../features/flight/flightConstants';

export const WORKSPACE_SIDE_PANE_WIDTH = 320;
export const WORKSPACE_PANEL_GAP = 16;
export const WORKSPACE_DEFAULT_MAP_LEFT = WORKSPACE_SIDE_PANE_WIDTH + WORKSPACE_PANEL_GAP; // 336
export const WORKSPACE_ACTIVE_TOP = 120;
export const WORKSPACE_IDLE_TOP = 16;

const BASE_WORKSPACE_W = 1476;
const BASE_WORKSPACE_H = 895;

export interface MapGeometry {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface PointerDragState {
    id: string;
    type: string;
    startX: number;
    startY: number;
    startLeft: number;
    startTop: number;
}

export interface PointerResizeState {
    id: string;
    type: string;
    startX: number;
    startY: number;
    startW: number;
    startH: number;
}

const DEFAULT_MAP_GEOMETRY: MapGeometry = {
    x: WORKSPACE_DEFAULT_MAP_LEFT,
    y: WORKSPACE_ACTIVE_TOP,
    width: 800,
    height: 600,
};

function scaleCoordinate(
    val: number,
    origin: number,
    scale: number,
): number {
    return origin + (val - origin) * scale;
}

/**
 * Manages floating/detached panel coordinates, drag-and-drop, resize handles,
 * responsive viewport scaling, and layout presets for FlightMode.
 */
export function useFlightWorkspaceLayout(isActive: boolean, isViewingData: boolean, activeParamCount: number) {
    const [detachedItems, setDetachedItems] = useState<DetachedItem[]>([]);
    const [isMapManual, setIsMapManual] = useState(false);
    const [mapGeometry, setMapGeometry] = useState<MapGeometry>(DEFAULT_MAP_GEOMETRY);
    const [resizingNode, setResizingNode] = useState<PointerResizeState | null>(null);
    const [draggingNode, setDraggingNode] = useState<PointerDragState | null>(null);
    const [, setLastWorkspaceSize] = useState<{ width: number; height: number } | null>(null);

    const resetLayout = useCallback(() => {
        setDetachedItems([]);
        setIsMapManual(false);
        setMapGeometry(DEFAULT_MAP_GEOMETRY);
    }, []);

    useEffect(() => {
        if (typeof window === 'undefined') return;

        const getWorkspaceSize = () => {
            const bounds = document.getElementById('workspace-bounds');
            if (bounds) {
                return { width: bounds.clientWidth, height: bounds.clientHeight };
            }
            return {
                width: window.innerWidth - WORKSPACE_SIDE_PANE_WIDTH,
                height: window.innerHeight - 72,
            };
        };

        setLastWorkspaceSize(getWorkspaceSize());

        const handleResize = () => {
            setLastWorkspaceSize(prev => {
                const newSize = getWorkspaceSize();
                if (!prev) return newSize;
                if (newSize.width === prev.width && newSize.height === prev.height) return prev;
                if (prev.width <= 0 || prev.height <= 0 || newSize.width <= 0 || newSize.height <= 0) return newSize;

                const scaleX = newSize.width / prev.width;
                const scaleY = newSize.height / prev.height;

                setMapGeometry(geom => ({
                    ...geom,
                    x: scaleCoordinate(geom.x, WORKSPACE_SIDE_PANE_WIDTH, scaleX),
                    y: scaleCoordinate(geom.y, WORKSPACE_ACTIVE_TOP, scaleY),
                    width: Math.max(300, geom.width * scaleX),
                    height: Math.max(200, geom.height * scaleY),
                }));

                setDetachedItems(items => items.map(item => ({
                    ...item,
                    x: scaleCoordinate(item.x, WORKSPACE_SIDE_PANE_WIDTH, scaleX),
                    y: scaleCoordinate(item.y, WORKSPACE_ACTIVE_TOP, scaleY),
                    width: Math.max(200, (item.width || WORKSPACE_SIDE_PANE_WIDTH) * scaleX),
                    height: Math.max(100, (item.height || 180) * scaleY),
                })));

                return newSize;
            });
        };

        window.addEventListener('resize', handleResize);
        return () => window.removeEventListener('resize', handleResize);
    }, []);

    const applyPreset = useCallback((presetId: string) => {
        const preset = LAYOUT_PRESETS.find(p => p.id === presetId);
        if (!preset) return;

        const bounds = document.getElementById('workspace-bounds');
        const attachedGraphsCount = activeParamCount - preset.items.filter(i => i.type === 'graph').length;
        const hasRightPane = isViewingData && attachedGraphsCount > 0;
        const rightPaneOffset = hasRightPane ? WORKSPACE_SIDE_PANE_WIDTH : 0;

        const currentW = (bounds ? bounds.clientWidth : (window.innerWidth - WORKSPACE_SIDE_PANE_WIDTH)) - rightPaneOffset;
        const currentH = bounds ? bounds.clientHeight : (window.innerHeight - 72);

        const scaleX = Math.max(0.1, currentW / BASE_WORKSPACE_W);
        const scaleY = Math.max(0.1, currentH / BASE_WORKSPACE_H);

        setDetachedItems(preset.items.map(item => ({
            ...item,
            x: Math.max(0, scaleCoordinate(item.x, WORKSPACE_SIDE_PANE_WIDTH, scaleX)),
            y: Math.max(WORKSPACE_IDLE_TOP, scaleCoordinate(item.y, WORKSPACE_ACTIVE_TOP, scaleY)),
            width: Math.max(200, (item.width || WORKSPACE_SIDE_PANE_WIDTH) * scaleX),
            height: Math.max(100, (item.height || 180) * scaleY),
        })));

        setIsMapManual(preset.mapManual);

        setMapGeometry({
            ...preset.mapGeometry,
            x: Math.max(0, scaleCoordinate(preset.mapGeometry.x, WORKSPACE_SIDE_PANE_WIDTH, scaleX)),
            y: Math.max(WORKSPACE_IDLE_TOP, scaleCoordinate(preset.mapGeometry.y, WORKSPACE_ACTIVE_TOP, scaleY)),
            width: Math.max(300, preset.mapGeometry.width * scaleX),
            height: Math.max(200, preset.mapGeometry.height * scaleY),
        });
    }, [activeParamCount, isViewingData]);

    const handleWorkspacePointerMove = useCallback((e: React.PointerEvent) => {
        if (resizingNode) {
            e.preventDefault();
            const dx = e.clientX - resizingNode.startX;
            const dy = e.clientY - resizingNode.startY;

            if (resizingNode.type === 'map') {
                setMapGeometry(prev => ({
                    ...prev,
                    width: Math.max(300, resizingNode.startW + dx),
                    height: Math.max(200, resizingNode.startH + dy),
                }));
                setIsMapManual(true);
            } else {
                setDetachedItems(prev => prev.map(i =>
                    i.id === resizingNode.id && i.type === resizingNode.type
                        ? {
                            ...i,
                            width: Math.max(200, resizingNode.startW + dx),
                            height: Math.max(100, resizingNode.startH + dy),
                        }
                        : i
                ));
            }
        } else if (draggingNode) {
            e.preventDefault();
            const dx = e.clientX - draggingNode.startX;
            const dy = e.clientY - draggingNode.startY;

            if (draggingNode.type === 'map') {
                const minY = isActive ? WORKSPACE_ACTIVE_TOP : WORKSPACE_IDLE_TOP;
                setMapGeometry(prev => ({
                    ...prev,
                    x: draggingNode.startLeft + dx,
                    y: Math.max(minY, draggingNode.startTop + dy),
                }));
            }
        }
    }, [resizingNode, draggingNode, isActive]);

    const clearPointerInteractions = useCallback(() => {
        if (resizingNode) setResizingNode(null);
        if (draggingNode) setDraggingNode(null);
    }, [resizingNode, draggingNode]);

    const handleWorkspaceDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
        e.preventDefault();
        const rawData = e.dataTransfer.getData('text/plain');
        if (!rawData) return;

        try {
            const data = JSON.parse(rawData);
            const boundingBox = e.currentTarget.getBoundingClientRect();

            const localX = e.clientX - boundingBox.left;
            const localY = e.clientY - boundingBox.top;

            const offsetXStr = e.dataTransfer.getData('offset-x');
            const offsetYStr = e.dataTransfer.getData('offset-y');
            const offsetX = offsetXStr ? parseInt(offsetXStr, 10) : 0;
            const offsetY = offsetYStr ? parseInt(offsetYStr, 10) : 0;

            const finalX = localX - offsetX;
            const finalY = localY - offsetY;

            if (data.type === 'map') {
                setIsMapManual(true);
                setMapGeometry(prev => ({ ...prev, x: finalX, y: finalY }));
                return;
            }

            setDetachedItems(prev => {
                const existing = prev.find(i => i.id === data.id && i.type === data.type);
                if (existing) {
                    return prev.map(i =>
                        i.id === data.id && i.type === data.type ? { ...i, x: finalX, y: finalY } : i
                    );
                }
                return [
                    ...prev,
                    {
                        id: data.id,
                        type: data.type,
                        x: finalX,
                        y: finalY,
                        width: data.width,
                        height: data.height,
                    },
                ];
            });
        } catch (err) {
            console.error('Drop error', err);
        }
    }, []);

    return {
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
    };
}
