// scripts/patch-luma.js
// Defensive patches for @luma.gl, @deck.gl, and @vis.gl/react-maplibre
// context creation, null-dereference guards, and MapLibre v6 worker syncing.
// Supports `--verify` to fail fast in CI if dependency updates break any patch.
const fs = require('fs');
const path = require('path');

const VERIFY_ONLY = process.argv.includes('--verify');

const PATCH_GROUPS = [
    {
        name: 'luma-canvas-context-maxTextureDimension2D',
        files: [
            'node_modules/@luma.gl/core/dist/adapter/canvas-context.js',
            'node_modules/@luma.gl/core/dist/index.cjs',
            'node_modules/@luma.gl/core/dist/dist.dev.js',
            'node_modules/@luma.gl/core/src/adapter/canvas-context.ts',
        ],
        transforms: [
            {
                target: 'const maxTextureDimension = this.device.limits.maxTextureDimension2D;',
                replacement: 'const maxTextureDimension = this.device?.limits?.maxTextureDimension2D || 4096;',
            },
        ],
    },
    {
        name: 'luma-webgl-debug-metadata-null-handle',
        files: [
            'node_modules/@luma.gl/webgl/dist/adapter/webgl-device.js',
            'node_modules/@luma.gl/webgl/dist/index.cjs',
            'node_modules/@luma.gl/webgl/dist/dist.dev.js',
            'node_modules/@luma.gl/webgl/src/adapter/webgl-device.ts',
        ],
        transforms: [
            {
                target: '_setWebGLDebugMetadata(handle, resource, options) {\n        // @ts-expect-error\n        handle.luma = resource;',
                replacement: '_setWebGLDebugMetadata(handle, resource, options) {\n        if (!handle) return;\n        // @ts-expect-error\n        handle.luma = resource;',
            },
            {
                target: '_setWebGLDebugMetadata(handle, resource, options) {\n        handle.luma = resource;',
                replacement: '_setWebGLDebugMetadata(handle, resource, options) {\n        if (!handle) return;\n        handle.luma = resource;',
            },
            {
                target: '_setWebGLDebugMetadata(handle, resource, options) {\n      handle.luma = resource;',
                replacement: '_setWebGLDebugMetadata(handle, resource, options) {\n      if (!handle) return;\n      handle.luma = resource;',
            },
            {
                target: '_setWebGLDebugMetadata(handle, resource, options) {\n          handle.luma = resource;',
                replacement: '_setWebGLDebugMetadata(handle, resource, options) {\n          if (!handle) return;\n          handle.luma = resource;',
            },
        ],
    },
    {
        name: 'luma-getWebGLContextData-null-gl',
        files: [
            'node_modules/@luma.gl/webgl/dist/context/helpers/webgl-context-data.js',
            'node_modules/@luma.gl/webgl/dist/context/debug/webgl-developer-tools.js',
            'node_modules/@luma.gl/webgl/dist/index.cjs',
            'node_modules/@luma.gl/webgl/dist/dist.dev.js',
            'node_modules/@luma.gl/webgl/src/context/helpers/webgl-context-data.ts',
            'node_modules/@luma.gl/webgl/src/context/debug/webgl-developer-tools.ts',
        ],
        transforms: [
            {
                target: 'export function getWebGLContextData(gl) {\n    // @ts-expect-error\n    const luma = gl.luma;',
                replacement: 'export function getWebGLContextData(gl) {\n    if (!gl) return { _polyfilled: false, _extensions: {} };\n    // @ts-expect-error\n    const luma = gl.luma;',
            },
            {
                target: 'export function getWebGLContextData(gl: WebGL2RenderingContext): WebGLContextData {\n  // @ts-expect-error\n  const luma = gl.luma;',
                replacement: 'export function getWebGLContextData(gl: WebGL2RenderingContext): WebGLContextData {\n  if (!gl) return { _polyfilled: false, _extensions: {} } as any;\n  // @ts-expect-error\n  const luma = gl.luma;',
            },
            {
                target: 'function getWebGLContextData(gl) {\n    gl.luma = gl.luma || {};',
                replacement: 'function getWebGLContextData(gl) {\n    if (!gl) return {};\n    gl.luma = gl.luma || {};',
            },
            {
                target: 'function getWebGLContextData(gl) {\n  gl.luma = gl.luma || {};',
                replacement: 'function getWebGLContextData(gl) {\n  if (!gl) return {};\n  gl.luma = gl.luma || {};',
            },
        ],
    },
    {
        name: 'luma-createBrowserContext-fallback',
        files: [
            'node_modules/@luma.gl/webgl/dist/context/helpers/create-browser-context.js',
            'node_modules/@luma.gl/webgl/dist/index.cjs',
            'node_modules/@luma.gl/webgl/dist/dist.dev.js',
            'node_modules/@luma.gl/webgl/src/context/helpers/create-browser-context.ts',
        ],
        transforms: [
            {
                target: `    // Creation failed with failIfMajorPerformanceCaveat - Try a Software GPU
    if (!gl && !webglContextAttributes.failIfMajorPerformanceCaveat) {
        webglProps.failIfMajorPerformanceCaveat = false;
        gl = canvas.getContext('webgl2', webglProps);
        if (gl) {
            // @ts-expect-error
            gl.luma ||= {};
            // @ts-expect-error
            gl.luma.softwareRenderer = true;
        }
    }`,
                replacement: `    // Fallback attempts if initial getContext fails
    if (!gl) {
        try { gl = canvas.getContext('webgl2', { ...webglProps, powerPreference: 'default' }); } catch (e) {}
    }
    if (!gl && !webglContextAttributes.failIfMajorPerformanceCaveat) {
        webglProps.failIfMajorPerformanceCaveat = false;
        try { gl = canvas.getContext('webgl2', webglProps); } catch (e) {}
    }
    if (!gl) {
        try { gl = canvas.getContext('webgl2'); } catch (e) {}
    }
    if (gl) {
        // @ts-expect-error
        gl.luma ||= {};
        if (!webglProps.failIfMajorPerformanceCaveat) {
            // @ts-expect-error
            gl.luma.softwareRenderer = true;
        }
    }`,
            },
            {
                target: `    canvas.addEventListener('webglcontextlost', (event) => onContextLost(event), false);
    canvas.addEventListener('webglcontextrestored', (event) => onContextRestored(event), false);
    // @ts-expect-error
    gl.luma ||= {};
    return gl;`,
                replacement: `    canvas.addEventListener('webglcontextlost', (event) => onContextLost?.(event), false);
    canvas.addEventListener('webglcontextrestored', (event) => onContextRestored?.(event), false);
    if (gl) {
        // @ts-expect-error
        gl.luma ||= {};
    }
    return gl;`,
            },
            {
                target: `  if (!gl && !webglContextAttributes.failIfMajorPerformanceCaveat) {
    webglProps.failIfMajorPerformanceCaveat = false;
    gl = canvas.getContext("webgl2", webglProps);
    if (gl) {
      gl.luma ||= {};
      gl.luma.softwareRenderer = true;
    }
  }`,
                replacement: `  if (!gl) {
    try { gl = canvas.getContext("webgl2", { ...webglProps, powerPreference: "default" }); } catch (e) {}
  }
  if (!gl && !webglContextAttributes.failIfMajorPerformanceCaveat) {
    webglProps.failIfMajorPerformanceCaveat = false;
    try { gl = canvas.getContext("webgl2", webglProps); } catch (e) {}
  }
  if (!gl) {
    try { gl = canvas.getContext("webgl2"); } catch (e) {}
  }
  if (gl) {
    gl.luma ||= {};
    if (!webglProps.failIfMajorPerformanceCaveat) {
      gl.luma.softwareRenderer = true;
    }
  }`,
            },
            {
                target: `  canvas.addEventListener("webglcontextlost", (event) => onContextLost(event), false);
  canvas.addEventListener("webglcontextrestored", (event) => onContextRestored(event), false);
  gl.luma ||= {};
  return gl;`,
                replacement: `  canvas.addEventListener("webglcontextlost", (event) => onContextLost?.(event), false);
  canvas.addEventListener("webglcontextrestored", (event) => onContextRestored?.(event), false);
  if (gl) {
    gl.luma ||= {};
  }
  return gl;`,
            },
        ],
    },
    {
        name: 'luma-animation-loop-error-return',
        files: [
            'node_modules/@luma.gl/engine/dist/animation-loop/animation-loop.js',
            'node_modules/@luma.gl/engine/dist/index.cjs',
            'node_modules/@luma.gl/engine/dist/dist.dev.js',
            'node_modules/@luma.gl/engine/src/animation-loop/animation-loop.ts',
        ],
        transforms: [
            {
                target: `            const error = err instanceof Error ? err : new Error('Unknown error');
            this.props.onError(error);
            // this._running = false; // TODO
            throw error;`,
                replacement: `            const error = err instanceof Error ? err : new Error('Unknown error');
            this.props.onError(error);
            return null;`,
            },
            {
                target: `      const error = err instanceof Error ? err : new Error("Unknown error");
      this.props.onError(error);
      throw error;`,
                replacement: `      const error = err instanceof Error ? err : new Error("Unknown error");
      this.props.onError(error);
      return null;`,
            },
            {
                target: `    const error = err instanceof Error ? err : new Error('Unknown error');
    this.props.onError(error);
    // this._running = false; // TODO
    throw error;`,
                replacement: `    const error = err instanceof Error ? err : new Error('Unknown error');
    this.props.onError(error);
    return null;`,
            },
            {
                target: `        const error = err instanceof Error ? err : new Error("Unknown error");
        this.props.onError(error);
        throw error;`,
                replacement: `        const error = err instanceof Error ? err : new Error("Unknown error");
        this.props.onError(error);
        return null;`,
            },
        ],
    },
    {
        name: 'deck-core-onerror-and-start',
        files: [
            'node_modules/@deck.gl/core/dist/lib/deck.js',
            'node_modules/@deck.gl/core/dist/index.cjs',
            'node_modules/@deck.gl/core/dist/dist.dev.js',
            'node_modules/@deck.gl/core/src/lib/deck.ts',
        ],
        transforms: [
            {
                target: 'onError: (error) => log.error(error.message, error.cause)(),',
                replacement: 'onError: (error) => log.warn(error?.message, error?.cause)(),',
            },
            {
                target: 'onError: (error: Error) => log.error(error.message, error.cause)(),',
                replacement: 'onError: (error: Error) => log.warn(error?.message, error?.cause)(),',
            },
            {
                target: 'this.animationLoop.start();',
                replacement: 'this.animationLoop.start()?.catch?.(() => {});',
            },
        ],
    },
    {
        name: 'react-maplibre-v6-compat',
        files: [
            'node_modules/@vis.gl/react-maplibre/dist/maplibre/maplibre.js',
            'node_modules/@vis.gl/react-maplibre/dist/index.cjs',
        ],
        transforms: [
            {
                target: 'e.viewState = this._propsedCameraUpdate || transformToViewState(this._map.transform);',
                replacement: 'e.viewState = this._propsedCameraUpdate || transformToViewState(this._map.transform || { center: this._map.getCenter(), zoom: this._map.getZoom(), pitch: this._map.getPitch(), bearing: this._map.getBearing(), padding: this._map.getPadding() });',
            },
            {
                target: 'map.transformCameraUpdate = this._onCameraUpdate;',
                replacement: 'map.setTransformCameraUpdate ? map.setTransformCameraUpdate(this._onCameraUpdate) : Object.assign(map, { transformCameraUpdate: this._onCameraUpdate });',
            },
            {
                target: 'if (viewState.width !== map.transform.width || viewState.height !== map.transform.height) {',
                replacement: 'const _trSize = map.transform; const _cw = _trSize ? _trSize.width : map.getCanvas()?.clientWidth; const _ch = _trSize ? _trSize.height : map.getCanvas()?.clientHeight; if (viewState.width !== _cw || viewState.height !== _ch) {',
            },
            {
                target: 'const tr = map.transform;',
                replacement: 'const tr = map.transform || { center: map.getCenter(), zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing(), padding: map.getPadding() };',
            },
            {
                target: 'if (map.style._loaded) {',
                replacement: 'if (map.style?._loaded) {',
            },
        ],
    },
];

let totalPatched = 0;
const failures = [];

for (const group of PATCH_GROUPS) {
    let groupVerifiedCount = 0;

    for (const relPath of group.files) {
        const fullPath = path.resolve(__dirname, '..', relPath);
        if (!fs.existsSync(fullPath)) continue;

        let content = fs.readFileSync(fullPath, 'utf8');
        let modified = false;

        for (const { target, replacement } of group.transforms) {
            if (content.includes(target)) {
                if (VERIFY_ONLY) {
                    failures.push(`[${group.name}] Unpatched target found in ${relPath}`);
                } else {
                    content = content.replaceAll(target, replacement);
                    modified = true;
                    groupVerifiedCount++;
                }
            } else if (content.includes(replacement)) {
                groupVerifiedCount++;
            }
        }

        if (modified && !VERIFY_ONLY) {
            fs.writeFileSync(fullPath, content, 'utf8');
            console.log(`[patch-luma] Patched ${relPath}`);
            totalPatched++;
        }
    }

    if (groupVerifiedCount === 0) {
        failures.push(`[${group.name}] Neither target nor replacement matched in any installed file`);
    }
}

// Sync/verify MapLibre v6 module worker into public/
const workerSrc = path.resolve(__dirname, '..', 'node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs');
const workerDest = path.resolve(__dirname, '..', 'public/maplibre-gl-worker.mjs');

if (!fs.existsSync(workerSrc)) {
    failures.push('[maplibre-worker] Missing node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs');
} else {
    const srcBuf = fs.readFileSync(workerSrc);
    const destBuf = fs.existsSync(workerDest) ? fs.readFileSync(workerDest) : null;
    if (!destBuf || !srcBuf.equals(destBuf)) {
        if (VERIFY_ONLY) {
            failures.push('[maplibre-worker] public/maplibre-gl-worker.mjs is missing or out of sync');
        } else {
            fs.writeFileSync(workerDest, srcBuf);
            console.log('[patch-luma] Synced public/maplibre-gl-worker.mjs');
        }
    }
}

if (VERIFY_ONLY) {
    if (failures.length > 0) {
        console.error('[patch-luma] Verification FAILED:');
        for (const f of failures) console.error(`  - ${f}`);
        process.exit(1);
    }
    console.log(`[patch-luma] Verification PASSED (${PATCH_GROUPS.length} patch groups + MapLibre worker verified).`);
} else {
    console.log(`[patch-luma] Total patched operations: ${totalPatched}`);
}
