// Client-side API wrapper with X-TMIT-Token authorization and daemon health probing

export const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || '0.0.0';
export const GITHUB_REPO = 'pashyatidar/tmit-plotter-2025-26';
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;

export interface DaemonHealth {
    available: boolean;
    version: string | null;
}

export function getStoredAuthToken(): string {
    if (typeof window === 'undefined') return '';
    return localStorage.getItem('tmit_auth_token') || '';
}

export function setStoredAuthToken(token: string) {
    if (typeof window === 'undefined') return;
    if (token) {
        localStorage.setItem('tmit_auth_token', token.trim());
    } else {
        localStorage.removeItem('tmit_auth_token');
    }
}

export async function tmitFetch(url: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers || {});
    const token = getStoredAuthToken();
    if (token && !headers.has('X-TMIT-Token')) {
        headers.set('X-TMIT-Token', token);
    }

    try {
        const res = await fetch(url, { ...init, headers });
        // If relative URL returned 404 and running in dev mode on port 3000, attempt fallback to port 3001
        if (res.status === 404 && typeof window !== 'undefined' && window.location.port === '3000' && url.startsWith('/')) {
            const fallbackUrl = `http://${window.location.hostname}:3001${url}`;
            const fallbackRes = await fetch(fallbackUrl, { ...init, headers }).catch(() => null);
            if (fallbackRes && fallbackRes.ok) {
                return fallbackRes;
            }
        }
        return res;
    } catch (err) {
        // Network error on relative URL: try port 3001 fallback
        if (typeof window !== 'undefined' && window.location.port === '3000' && url.startsWith('/')) {
            const fallbackUrl = `http://${window.location.hostname}:3001${url}`;
            const fallbackRes = await fetch(fallbackUrl, { ...init, headers }).catch(() => null);
            if (fallbackRes) {
                return fallbackRes;
            }
        }
        throw err;
    }
}

/**
 * Probes `/health` with a short timeout and verifies JSON payload shape
 * so static SPA hosts that return HTTP 200 HTML for unknown paths do not false-positive.
 */
export async function checkDaemonHealth(timeoutMs: number = 2000): Promise<DaemonHealth> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await tmitFetch('/health', { signal: controller.signal });
        if (!res.ok) return { available: false, version: null };
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
            return { available: false, version: null };
        }
        const data = await res.json();
        if (data?.status === 'ok') {
            return {
                available: true,
                version: typeof data.version === 'string' ? data.version : null,
            };
        }
        return { available: false, version: null };
    } catch {
        return { available: false, version: null };
    } finally {
        clearTimeout(timer);
    }
}
