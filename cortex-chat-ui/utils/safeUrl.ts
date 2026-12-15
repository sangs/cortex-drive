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
