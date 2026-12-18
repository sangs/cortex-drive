/**
 * Safe link URLs (retro review A7-M3). A stored or shared URL becomes an <a href> only when it is an absolute
 * http(s) URL; javascript:, data:, file:, relative and empty values are never rendered as links.
 * One helper for every page that renders a node's links (GraphViewer, BentoDetailPanel, graph-view/[token]).
 */
import urlSchemes from '../config/url-schemes.json' with { type: 'json' };

const ALLOWED = new Set<string>(urlSchemes.allowedSchemes.map(s => `${s.toLowerCase()}:`));

/** The URL (trimmed) when it is an absolute http(s) URL with a host, otherwise undefined. */
export function safeHttpUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    try {
        const u = new URL(trimmed);
        return ALLOWED.has(u.protocol.toLowerCase()) && u.host ? trimmed : undefined;
    } catch {
        return undefined;
    }
}

export const isSafeHttpUrl = (value: unknown): boolean => safeHttpUrl(value) !== undefined;

const GUEST_PROFILE_PREFIX = '/graph-view/';
const ALLOWED_GUEST_ORIGIN = 'https://app.cortex-drive.com';

/**
 * Validate the landing page guest career profile URL (S4-10).
 * Accepts only a relative `/graph-view/<token>` path or `https://app.cortex-drive.com/graph-view/<token>`.
 */
export function validateGuestProfileUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed)) return undefined;

    let parsed: URL;
    const isRelative = trimmed.startsWith('/');
    if (isRelative) {
        if (trimmed.startsWith('//') || trimmed.includes('..')) return undefined;
        try {
            parsed = new URL(trimmed, ALLOWED_GUEST_ORIGIN);
        } catch {
            return undefined;
        }
    } else {
        const safe = safeHttpUrl(trimmed);
        if (!safe) return undefined;
        try {
            parsed = new URL(safe);
        } catch {
            return undefined;
        }
    }

    if (parsed.protocol !== 'https:' || parsed.origin !== ALLOWED_GUEST_ORIGIN) return undefined;
    if (!parsed.pathname.startsWith(GUEST_PROFILE_PREFIX) || parsed.pathname.length <= GUEST_PROFILE_PREFIX.length) {
        return undefined;
    }
    return isRelative ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
}

let warnedInvalidGuestUrl = false;

export function resolveGuestProfileUrl(value: unknown): string | null {
    const valid = validateGuestProfileUrl(value);
    if (valid) return valid;
    if (!warnedInvalidGuestUrl) {
        warnedInvalidGuestUrl = true;
        console.warn('[LANDING] GUEST_PROFILE_URL unset or invalid');
    }
    return null;
}
