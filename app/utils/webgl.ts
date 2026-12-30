/**
 * WebGL2 capability detection and context lifecycle helpers.
 * Avoids throwing unhandled Deck.gl / luma.gl errors when WebGL2 is unavailable
 * and ensures WebGL contexts are explicitly released on unmount to prevent
 * Chrome's per-origin WebGL context limit (typically 16) from exhausting.
 */

export function probeWebGL2Support(): boolean {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return false;
    }

    try {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;

        const gl =
            (canvas.getContext('webgl2', {
                powerPreference: 'default',
                failIfMajorPerformanceCaveat: false,
            }) as WebGL2RenderingContext | null) ||
            (canvas.getContext('webgl2') as WebGL2RenderingContext | null);

        if (!gl) {
            return false;
        }

        // Release scratch probe context immediately so we consume 0 active GPU slots
        releaseWebGLContext(gl);
        return true;
    } catch {
        return false;
    }
}

export function isWebGLContextError(err: unknown): boolean {
    const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
    return (
        msg.includes('webgl') ||
        msg.includes('context is lost') ||
        msg.includes('context creation') ||
        msg.includes('no device provided') ||
        msg.includes('no matching device')
    );
}

export function releaseWebGLContext(gl: unknown): void {
    if (!gl || typeof (gl as WebGL2RenderingContext).getExtension !== 'function') {
        return;
    }
    try {
        const ctx = gl as WebGL2RenderingContext;
        if (!ctx.isContextLost?.()) {
            ctx.getExtension('WEBGL_lose_context')?.loseContext();
        }
    } catch {
        // Ignore cleanup errors on already-disposed contexts
    }
}
