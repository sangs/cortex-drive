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
// ONE URL pattern for both readers (tool results and answers). '_' counts as a boundary, not a word char, so
// "_www.x.example_" is matched; '>' ends a URL (autolinks).
const URL_SOURCE = String.raw`(?:https?:\/\/|(?<![@A-Za-z0-9.])www\.)[^\s)\]"'<>]+`;
const urlRegex = () => new RegExp(URL_SOURCE, 'gi');
const MAX_WALK_DEPTH = 12;
// Which keys carry tool-returned URLs lives in config/tool_url_fields.json (data, not code).
const FIELDS = require('../config/tool_url_fields.json');
const URL_KEYS = new Set(FIELDS.url_keys.map(k => k.toLowerCase()));
// Image URL fields (whole-token match, from config) are never grounded: third-party hotlinks from fetched pages.
const UNGROUNDED_KEYS = FIELDS.ungrounded_key_patterns.map(p => new RegExp(p, 'i'));
const IMAGE_ALLOWLIST = FIELDS.image_allowlist || [];
const isUrlKey = (k) => { const l = k.toLowerCase(); return URL_KEYS.has(l) || FIELDS.url_key_suffixes.some(x => l.endsWith(x)); };

/**
 * URLs a tool returned in URL-typed fields only (RB-1 / security review M3). Free text (text, content, chunk,
 * transcript, summary, description, error ...) is never a source: a URL planted in a document or echoed from the tool
 * arguments must not become "grounded". A URL field holds the URL itself (string) or a list of them / of objects.
 */
function extractUrlsDeep(value, out = new Set(), depth = 0, inUrlField = false) {
    if (value == null || depth > MAX_WALK_DEPTH) return out;
    if (typeof value === 'string') {
        if (inUrlField) for (const m of value.trim().matchAll(urlRegex())) { out.add(m[0]); out.add(normalize(m[0])); }
    } else if (Array.isArray(value)) {
        value.forEach(v => extractUrlsDeep(v, out, depth + 1, inUrlField));
    } else if (typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
            // Skips only a URL leaf (string or list of strings), never a nested object that merely has such a name.
            const leaf = typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string'));
            if (leaf && UNGROUNDED_KEYS.some(re => re.test(k))) continue;
            extractUrlsDeep(v, out, depth + 1, isUrlKey(k));
        }
    }
    return out;
}

function auditResponseUrls(content, seenUrls, log = console) {
    if (!content) return content;
    const seen = new Set([...(seenUrls || [])].map(normalize));
    // Markdown images auto-load from the URL (data leaves through the target): drop EVERY image unless its target is on
    // the config allowlist (empty today); keep the alt text.
    let audited = content.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)[^)]*\)/g, (match, alt, target) => {
        if (IMAGE_ALLOWLIST.some(prefix => target.startsWith(prefix))) return match;   // none today (config)
        log.warn(`[GROUNDING] Removing markdown image: ${normalize(target).slice(0, 120)}`);
        return alt;
    });
    audited = audited.replace(new RegExp(String.raw`\[([^\]]+)\]\((${URL_SOURCE})\)`, 'gi'), (match, text, url) => {
        if (seen.has(normalize(url))) return match;
        log.warn(`[GROUNDING] Removing hallucinated link: ${normalize(url)}`);
        return text;
    });
    audited = audited.replace(urlRegex(), (url) => {
        if (seen.has(normalize(url))) return url;
        log.warn(`[GROUNDING] Replacing hallucinated bare URL: ${normalize(url)}`);
        return PLACEHOLDER + (url.match(TRAIL) || [''])[0];
    });
    return audited;
}

module.exports = { auditResponseUrls, extractUrlsDeep, normalizeUrl: normalize, PLACEHOLDER };
