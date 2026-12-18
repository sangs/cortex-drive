'use strict';
/**
 * Delexicaliser (System One routing design 2026-11-30 §2; task S1-2). Deterministic: no LLM, no network.
 *
 * Replaces the names a question mentions with role placeholders before classification:
 *   "How did Sangeetha's talks influence Cortex-Drive?" → "How did {person}'s {kind} influence {title}?"
 * so the classifier learns question shapes (one model for every tenant), training data holds no tenant content, and
 * no name leaves our systems when the provider is external.
 *
 * Only names in the asker's routing lookups are replaced (buildRoutingLookups(): already filtered to what the asker
 * may open, AP-30); a name outside them stays literal, so nothing hidden shapes the result. Matching reuses routing
 * v2's own finders (findAll with { all: true }, titleNames) and the manifests' kind vocabulary: one list, many readers.
 * Placeholders and tie-break order are config (config/system_one.json).
 *
 *   delexicalise(text, lookups) → { text, slots: [{ role, start, end }] }   (slots index the ORIGINAL text)
 */
const CFG = require('../config/system_one.json');
const { findAll, titleNames } = require('./routing_v2.js');
const { buildKindVocabulary } = require('./kind_vocabulary');

const KIND_VOCAB = buildKindVocabulary();   // the manifests' kind words (same source as kindMentions)

const ROLES = Object.freeze({ PERSON: 'person', TITLE: 'title', TOPIC: 'topic', KIND: 'kind' });

/** Every candidate mention with its role, from the asker's lookups. Overlaps are resolved by the caller. */
function candidates(q, lookups) {
    const out = [];
    const add = (role, hits, domainsOf = null) => {
        for (const h of hits) out.push({ role, start: h.start, end: h.end, ...(domainsOf ? { domains: domainsOf(h) } : {}) });
    };
    const ALL = { all: true };   // every occurrence, not just the first (a repeated name must not leak through)
    add(ROLES.PERSON, findAll(q, lookups.person || new Map(), ALL));
    // A visible person's distinctive first or last name ("Sangeetha"), and name parts several visible people share
    // ("David"): both are a person mention for the question's shape, whichever person it is.
    for (const p of [...(lookups.personPart || []), ...(lookups.personPartShared || [])]) {
        for (const m of q.matchAll(new RegExp(p.pattern.source, 'giu'))) {
            out.push({ role: ROLES.PERSON, start: m.index, end: m.index + m[0].length });
        }
    }
    add(ROLES.TITLE, findAll(q, titleNames(lookups), ALL));
    add(ROLES.TOPIC, findAll(q, lookups.topics || new Map(), ALL));
    // A kind word keeps its domain(s) from the manifests (D-18): vocabulary, never tenant content.
    add(ROLES.KIND, findAll(q, KIND_VOCAB, ALL), h => [...new Set((h.value || []).map(m => m.domain))].sort());
    return out;
}

/** Longest first; equal lengths by config role_priority; then leftmost. Keeps non-overlapping spans. */
function pick(cands, priority = CFG.role_priority) {
    const rank = role => { const i = priority.indexOf(role); return i < 0 ? priority.length : i; };
    const sorted = [...cands].sort((a, b) => (b.end - b.start) - (a.end - a.start) || rank(a.role) - rank(b.role) || a.start - b.start);
    const kept = [];
    for (const c of sorted) if (!kept.some(k => c.start < k.end && c.end > k.start)) kept.push(c);
    return kept.sort((a, b) => a.start - b.start);
}

/** "{kind}" → "{kind:podcast}" (several domains joined, e.g. "{kind:career|document|website}") when typed_roles has it. */
function placeholderFor(slot, cfg) {
    const base = cfg.placeholders[slot.role];
    if (!(cfg.typed_roles || []).includes(slot.role) || !slot.domains || !slot.domains.length) return base;
    return `${base.slice(0, -1)}:${slot.domains.join(cfg.type_separator || '|')}}`;
}

function delexicalise(text, lookups = {}, cfg = CFG) {
    const q = String(text || '');
    const slots = pick(candidates(q, lookups), cfg.role_priority);
    let out = '';
    let at = 0;
    for (const s of slots) {
        out += q.slice(at, s.start) + placeholderFor(s, cfg);
        at = s.end;
    }
    return { text: out + q.slice(at), slots };
}

module.exports = { delexicalise, ROLES };
