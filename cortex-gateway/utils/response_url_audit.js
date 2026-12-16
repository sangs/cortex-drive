'use strict';
/**
 * Grounding layer 2 (Invariant 11, AP-15; retro RB-1, 2026-12-16): strip every http(s)/www URL in an LLM answer that
 * was not returned by a tool this turn. An EMPTY seen-set means "no tool returned any URL", so every URL is stripped
 * (it used to return early, which let invented URLs through on turns with no URLs in tool results).
 * Markdown links keep their display text; bare URLs become the placeholder.
 */
const PLACEHOLDER = '[source not in graph]';
// Trailing punctuation and markdown emphasis (*, _) are not part of a URL; one trailing slash is ignored.
const normalize = (u) => String(u).replace(/[.,;:!?*_]+$/, '').replace(/\/$/, '');

function auditResponseUrls(content, seenUrls, log = console) {
    if (!content) return content;
    const seen = new Set([...(seenUrls || [])].map(normalize));
    let audited = content.replace(/\[([^\]]+)\]\(((?:https?:\/\/|www\.)[^\s)]+)\)/gi, (match, text, url) => {
        if (seen.has(normalize(url))) return match;
        log.warn(`[GROUNDING] Removing hallucinated link: ${normalize(url)}`);
        return text;
    });
    audited = audited.replace(/(?:https?:\/\/|\bwww\.)[^\s)\]"'<]+/gi, (url) => {
        if (seen.has(normalize(url))) return url;
        log.warn(`[GROUNDING] Replacing hallucinated bare URL: ${normalize(url)}`);
        return PLACEHOLDER;
    });
    return audited;
}

module.exports = { auditResponseUrls, normalizeUrl: normalize, PLACEHOLDER };
