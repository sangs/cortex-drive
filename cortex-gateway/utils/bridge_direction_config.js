'use strict';
/**
 * The one loader of config/bridge_direction.json (design 2026-12-15 §3.1, §3.1a): the side-split phrasing, the wording,
 * the first-person words and the causal-phrase denylist. Readers: sides() in utils/bridge_plan.js, BRIDGE_RE in
 * utils/routing_v2.js, utils/bridge_direction.js. Fails loudly at load (boot check): a malformed pattern, a pattern
 * without named groups `from` and `to`, an unknown key or a missing wording line throws, never a silent default.
 */
const RAW = require('../config/bridge_direction.json');
const ROLES = require('../config/relationship_sets.json').DIRECTION_ROLES;

const PATTERN_KEYS = new Set(['id', 'claim', 'routes_bridge', 'requires_anchor', 'source']);
const TOP_KEYS = new Set(['_comment', 'patterns', 'first_person_words', 'first_person_standalone_words', 'relative_pronouns', 'relative_clause_stop_chars', 'quote_chars', 'max_verb_retries', 'wider_claim_verbs', 'causal_denylist', 'outcomes', 'wording']);
const WORDING_KEYS = ['person_linked', 'person_named', 'supported', 'reverse', 'neither', 'neither_topics', 'unverifiable',
    'no_link', 'ambiguous_question', 'ambiguous_both_people', 'same_person', 'same_person_asker', 'ambiguous_person_label', 'link_unavailable', 'link_unavailable_no_chains', 'clarify_truncated_note', 'clarify_too_many_same_name'];
const ROLE_NAMES = ['influencer', 'influenced'];

function fail(message) { throw new Error(`[bridge_direction.json] ${message}`); }

function load(raw = RAW, roles = ROLES) {
    for (const k of Object.keys(raw)) if (!TOP_KEYS.has(k)) fail(`unknown key ${k}`);
    if (!Array.isArray(raw.patterns) || !raw.patterns.length) fail('patterns must be a non-empty list');
    const ids = new Set();
    const patterns = raw.patterns.map(p => {
        for (const k of Object.keys(p)) if (!PATTERN_KEYS.has(k)) fail(`pattern ${p.id}: unknown key ${k}`);
        if (!p.id || ids.has(p.id)) fail(`pattern id missing or duplicated: ${p.id}`);
        ids.add(p.id);
        for (const flag of ['claim', 'routes_bridge', 'requires_anchor']) {
            if (typeof p[flag] !== 'boolean') fail(`pattern ${p.id}: ${flag} must be true or false`);
        }
        if (!/\(\?<from>/.test(p.source) || !/\(\?<to>/.test(p.source)) fail(`pattern ${p.id}: named groups from and to are required`);
        let re;
        try { re = new RegExp(p.source, 'id'); } catch (e) { fail(`pattern ${p.id}: ${e.message}`); }
        return { id: p.id, claim: p.claim, routesBridge: p.routes_bridge, requiresAnchor: p.requires_anchor, re };
    });
    for (const key of ['first_person_words', 'first_person_standalone_words', 'relative_pronouns', 'relative_clause_stop_chars', 'wider_claim_verbs', 'causal_denylist', 'outcomes']) {
        if (!Array.isArray(raw[key]) || !raw[key].length || raw[key].some(w => typeof w !== 'string' || !w.trim())) fail(`${key} must be a non-empty list of words`);
    }
    for (const k of WORDING_KEYS) if (typeof (raw.wording || {})[k] !== 'string' || !raw.wording[k]) fail(`wording.${k} missing`);
    for (const role of ROLE_NAMES) {
        const spec = roles && roles[role];
        if (!spec || !Object.values(spec).every(list => Array.isArray(list) && list.length)) fail(`config/relationship_sets.json DIRECTION_ROLES.${role} missing or empty (run scripts/generate_ontology.py)`);
    }
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // "my / me / mine" in any case; a bare "i" in any case as a word of its own, but not beside "/", "." or a digit ("i/o",
    // "I.", "I2"), an apostrophe ("Hawai'i") or a bracket marker ("(i)", "i)") and, by the caller masking catalog titles first, not inside a title ("Part I").
    const lower = new RegExp(`(?<![\\p{L}\\p{N}'])(?:${raw.first_person_words.map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'iu');
    const standalone = new RegExp(`(?<![\\p{L}\\p{N}./'’(])(?:${raw.first_person_standalone_words.map(esc).join('|')})(?![\\p{L}\\p{N}./)])`, 'iu');
    const hasFirstPerson = text => { const t = String(text || ''); return lower.test(t) || standalone.test(t); };
    if (!Number.isInteger(raw.max_verb_retries) || raw.max_verb_retries < 1) fail('max_verb_retries must be a positive integer');
    // A relative pronoun that ends the side after any text ("the talk that", "the episode, which", "(2021) that", "— which"), except after a stop character (config relative_clause_stop_chars: ellipsis, sentence punctuation); a side that is only a pronoun ("that", as in
    // "How did that influence my podcast?") points at something and is not a relative clause. Known limit: a relative clause
    // with its own subject ("the episode which my talk inspired") is not detected.
    // Stop and quote characters are single code points, escaped for a character class (including "-" and "]").
    for (const key of ['relative_clause_stop_chars', 'quote_chars']) {
        if (!Array.isArray(raw[key]) || !raw[key].length || raw[key].some(c => typeof c !== 'string')) fail(`${key} must be a non-empty list of strings`);
        if (raw[key].some(c => [...c].length !== 1)) fail(`${key} must be single characters`);
    }
    const cls = chars => chars.map(c => c.replace(/[\\\]\[^-]/g, '\\$&')).join('');
    const pron = raw.relative_pronouns.map(esc).join('|');
    const endsWithRelative = new RegExp(`\\S(?<![${cls(raw.relative_clause_stop_chars)}])\\s+(?:${pron})\\s*$`, 'iu');
    // A pronoun right after a closing quote ("the talk" that influence …): when no later verb exists it is read as the subject.
    const endsWithQuotedRelative = new RegExp(`[${cls(raw.quote_chars)}]\\s+(?:${pron})\\s*$`, 'iu');
    const stems = raw.wider_claim_verbs.map(esc).join('|');
    return {
        patterns,
        maxVerbRetries: raw.max_verb_retries,
        routing: patterns.filter(p => p.routesBridge),                   // BRIDGE_RE: the pattern alone makes a bridge
        anchored: patterns.filter(p => !p.routesBridge && p.requiresAnchor),   // a bridge only with a person / first-person word
        hasFirstPerson,
        endsWithQuotedRelative: text => endsWithQuotedRelative.test(String(text || '')),
        endsWithRelative: text => endsWithRelative.test(String(text || '')),   // "the talk that" + verb = a relative clause, not the main verb
        widerClaimVerbs: new RegExp(`\\b(?:${stems})(?:e?s|e?d|ing)?\\b`, 'i'),   // whole words only: "lead", "led", "shaped", not "leadership"
        causalDenylist: raw.causal_denylist.map(s => s.toLowerCase()),
        outcomes: raw.outcomes,
        wording: raw.wording,
        roles,
    };
}

/** The text with each span replaced by same-length filler, so a pattern cannot split or match inside a catalog title. */
function maskSpans(text, spans) {
    let out = String(text);
    for (const [start, end] of spans) out = out.slice(0, start) + 'x'.repeat(end - start) + out.slice(end);
    return out;
}

module.exports = { ...load(), load, fail, maskSpans };
