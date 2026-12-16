'use strict';
/**
 * Grounding layer 2 (Invariant 11, AP-15; retro RB-1, 2026-12-16): strip every http(s)/www URL in an LLM answer that
 * was not returned by a tool this turn. An EMPTY seen-set means "no tool returned any URL", so every URL is stripped
 * (it used to return early, which let invented URLs through on turns with no URLs in tool results).
 * Markdown links keep their display text; bare URLs become the placeholder. "Returned by a tool" means a URL-typed field
 * (config/tool_url_fields.json), never free text or an image list. EVERY markdown image (inline or reference style) is
 * stripped to its alt text unless its origin and path are on the config allowlist (empty today).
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
function extractUrlsDeep(value, out = new Set(), depth = 0, inUrlField = false, ungrounded = false) {
    if (value == null || depth > MAX_WALK_DEPTH || ungrounded) return out;
    if (typeof value === 'string') {
        if (inUrlField) for (const m of value.trim().matchAll(urlRegex())) { out.add(m[0]); out.add(normalize(m[0])); }
    } else if (Array.isArray(value)) {
        value.forEach(v => extractUrlsDeep(v, out, depth + 1, inUrlField, false));
    } else if (typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
            // Anything under an image-named key (string, list, list of objects, object) is never grounded: pass the flag down.
            extractUrlsDeep(v, out, depth + 1, isUrlKey(k), UNGROUNDED_KEYS.some(re => re.test(k)));
        }
    }
    return out;
}

/** An image target is shown only when its parsed origin matches an allowlist entry and its path starts with the entry's path. */
function imageAllowed(target, allowlist = IMAGE_ALLOWLIST) {
    let t;
    try { t = new URL(target); } catch { return false; }
    return allowlist.some(entry => {
        try { const e = new URL(entry); const base = e.pathname.endsWith('/') ? e.pathname : e.pathname + '/';   // segment-aware: /img matches /img/a, not /imgx/a
        return e.origin === t.origin && (t.pathname === e.pathname || t.pathname.startsWith(base)); } catch { return false; }
    });
}

function auditResponseUrls(content, seenUrls, log = console) {
    if (!content) return content;
    const seen = new Set([...(seenUrls || [])].map(normalize));
    // Markdown images auto-load from the URL (data leaves through the target): drop EVERY image unless its target is on
    // the config allowlist (empty today); keep the alt text.
    let audited = content.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)[^)]*\)/g, (match, alt, target) => {
        if (imageAllowed(target)) return match;   // none today (config)
        log.warn(`[GROUNDING] Removing markdown image: ${normalize(target).slice(0, 120)}`);
        return alt;
    });
    // Reference-style images (![alt][ref], ![alt][], ![alt]) load from a definition elsewhere in the answer: strip them too.
    const stripRef = (m, alt) => { log.warn(`[GROUNDING] Removing reference-style markdown image: ${String(alt).slice(0, 60)}`); return alt; };
    audited = audited.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, stripRef).replace(/!\[([^\]]+)\](?![(\[])/g, stripRef);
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

module.exports = { auditResponseUrls, extractUrlsDeep, imageAllowed, normalizeUrl: normalize, PLACEHOLDER };
