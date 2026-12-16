'use strict';
/**
 * Grounding layer 2 (Invariant 11, AP-15; retro RB-1, 2026-12-16): strip every http(s)/www URL in an LLM answer that
 * was not returned by a tool this turn. An EMPTY seen-set means "no tool returned any URL", so every URL is stripped
 * (it used to return early, which let invented URLs through on turns with no URLs in tool results).
 * Markdown links keep their display text; bare URLs become the placeholder.
 */
const PLACEHOLDER = '[source not in graph]';
// Trailing punctuation and markdown emphasis (*, _) are not part of a URL; one trailing slash is ignored.
const TRAIL = /[.,;:!?*_]+$/;
const normalize = (u) => String(u).replace(TRAIL, '').replace(/\/$/, '');
const URL_IN_TEXT = /(?:https?:\/\/|(?<![@\w.])www\.)[^\s)\]"'<>]+/gi;
const MAX_WALK_DEPTH = 12;

/**
 * Every URL anywhere in a parsed tool result (RB-1 review): walks arrays and nested objects and collects any URL found
 * in any string value (episode_link, *_link, url, urls, links, properties.url, chunk text ...). A URL a tool returned
 * verbatim is grounded wherever it sits; nothing is matched by key name so a new tool shape needs no code change.
 */
function extractUrlsDeep(value, out = new Set(), depth = 0) {
    if (value == null || depth > MAX_WALK_DEPTH) return out;
    if (typeof value === 'string') {
        for (const m of value.matchAll(URL_IN_TEXT)) { out.add(m[0]); out.add(normalize(m[0])); }
    } else if (Array.isArray(value)) {
        value.forEach(v => extractUrlsDeep(v, out, depth + 1));
    } else if (typeof value === 'object') {
        Object.values(value).forEach(v => extractUrlsDeep(v, out, depth + 1));
    }
    return out;
}

function auditResponseUrls(content, seenUrls, log = console) {
    if (!content) return content;
    const seen = new Set([...(seenUrls || [])].map(normalize));
    let audited = content.replace(/\[([^\]]+)\]\(((?:https?:\/\/|www\.)[^\s)]+)\)/gi, (match, text, url) => {
        if (seen.has(normalize(url))) return match;
        log.warn(`[GROUNDING] Removing hallucinated link: ${normalize(url)}`);
        return text;
    });
    audited = audited.replace(/(?:https?:\/\/|(?<![@\w.])www\.)[^\s)\]"'<]+/gi, (url) => {
        if (seen.has(normalize(url))) return url;
        log.warn(`[GROUNDING] Replacing hallucinated bare URL: ${normalize(url)}`);
        return PLACEHOLDER + (url.match(TRAIL) || [''])[0];
    });
    return audited;
}

module.exports = { auditResponseUrls, extractUrlsDeep, normalizeUrl: normalize, PLACEHOLDER };
