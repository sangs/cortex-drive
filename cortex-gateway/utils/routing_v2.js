'use strict';
/**
 * Routing v2 (cross-domain discovery design 2026-11-09 §4.1, §4.5). Deterministic: no LLM, no paid call.
 *
 * Output (backward compatible — `domain` and `confident` mean what classifyDomain's do):
 *   { domain, confident, mode, domains, domain_scores, roles: {subject, topic, container}, content_kind, clarify? }
 *   mode: single | cross | bridge | clarify | discovery
 *
 * Order of decisions (labelling rules G1–G8 in tests/routing_eval/README.md):
 *   1. Bridge phrasing ("how did X influence Y", "relation between") → bridge over the domains named.
 *   2. Document structure ("on page 3 of", "according to the paper") → document.
 *   3. A name part shared by two visible people and no full name → clarify ("Which David?").
 *   4. Explicit scope words (incl. containers: "the … page", "episodes") → those domains; a career person asking
 *      about their own work adds career.
 *   5. A named person → the domains of their own work (catalog `work_domains`).
 *   6. A source title (not also a topic) → its domain.
 *   7. Topics → every domain with content on them (coverage check): one → single, several → cross.
 *   8. Nothing recognised → discovery (AP-21: domain stays the safe default, confident=false).
 * Names come from routing lookups already filtered to what the asker may open (AP-30); coverage is the caller's
 * permission-filtered check (MCP/Bento domain_coverage), so nothing hidden can shape the answer.
 */
const CFG = require('../config/intent_keywords.js');
const { INTENT_PATTERNS } = require('./intent_classifier.js');
const { documentDomainEnabled } = require('./feature_flags');
const DIRECTION = require('./bridge_direction_config');

const SAFE_DEFAULT = 'career';
const CAREER = 'career';
const DOCUMENT = 'document';
const CROSS_DOMAIN = 'cross_domain';
const { contentDomainIds, externalSignal } = require('./domain_ids');
const KNOWN_DOMAINS = contentDomainIds().map(externalSignal);   // routing names, from the manifests
const SCORE = { scope: 1.0, subject: 0.9, title: 0.9, coverage: 0.6, contentKind: 0.1 };

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = phrase => new RegExp(`(?<![\\p{L}\\p{N}])${esc(phrase)}(?![\\p{L}\\p{N}])`, 'iu');
const WORK_RE = (CFG.subjectWorkWords || []).length ? new RegExp(`\\b(?:${CFG.subjectWorkWords.map(esc).join('|')})\\b`, 'i') : null;
const BRIDGE_RE = [
    ...INTENT_PATTERNS.filter(p => p.domain_signal === CROSS_DOMAIN).map(p => p.pattern),
    ...(CFG.routingBridgePatternSource ? [new RegExp(CFG.routingBridgePatternSource, 'i')] : []),
    // The planner's direction shapes also make a question a bridge: one list, two readers (held-out round 1, G5),
    // now config/bridge_direction.json through utils/bridge_direction_config.js (design 2026-12-15 §3.1a). Only rows with
    // routes_bridge feed this list; BRIDGE_ANCHORED_RE rows (passive / "led to" claims) route bridge only next to an anchor.
    ...DIRECTION.routing.map(p => p.re),
];
const BRIDGE_DIRECTION_RE = DIRECTION.routing.map(p => p.re);   // tested on the title-masked question; Phase R patterns on the raw one
const BRIDGE_BASE_RE = BRIDGE_RE.filter(re => !BRIDGE_DIRECTION_RE.includes(re));
const BRIDGE_ANCHORED_RE = DIRECTION.anchored.map(p => p.re);
const DOCUMENT_STRUCTURE_RE = INTENT_PATTERNS.filter(p => p.domain_signal === DOCUMENT).map(p => p.pattern);
const { isSmallTalk } = require('./grounding_guard');
const OUT_OF_SCOPE = (CFG.outOfScope || []).map(o => ({ re: new RegExp(o.patternSource, 'i'), label: o.label }));
const OPEN_DISCOVERY_RE = CFG.openDiscoveryPatternSource ? new RegExp(CFG.openDiscoveryPatternSource, 'i') : null;
const OVERVIEW_QUESTION_RE = CFG.overviewQuestionPatternSource ? new RegExp(CFG.overviewQuestionPatternSource, 'i') : null;
const PERSON_PRONOUN_RE = CFG.personPronounPatternSource ? new RegExp(CFG.personPronounPatternSource, 'i') : null;
// §4.5 modes that answer without search or LLM; the domain stays the safe default (AP-21).
const NO_SEARCH_MODES = ['small_talk', 'out_of_scope', 'overview'];

function enabled(domain) { return domain !== DOCUMENT || documentDomainEnabled(); }

/**
 * Longest-first, non-overlapping matches of `names` (lowercase → value) in q, plural tolerant.
 * Default: the first free occurrence of each name (routing only needs presence). `{ all: true }`: every free
 * occurrence (the delexicaliser must replace each one, utils/delexicalise.js).
 */
function findAll(q, names, { all = false } = {}) {
    const hits = [];
    const taken = [];
    const keys = [...names.keys()].sort((a, b) => b.length - a.length);
    for (const key of keys) {
        for (const form of new Set([key, key.endsWith('s') ? key.slice(0, -1) : `${key}s`])) {
            // Default: only the first occurrence is considered, exactly as before (an overlapping one is skipped).
            const matches = all ? [...q.matchAll(new RegExp(wordRe(form).source, 'giu'))] : [wordRe(form).exec(q)].filter(Boolean);
            let found = false;
            for (const m of matches) {
                const [start, end] = [m.index, m.index + m[0].length];
                if (taken.some(([s, e]) => start < e && end > s)) continue;
                taken.push([start, end]);
                hits.push({ key, value: names.get(key), start, end });
                found = true;
                if (!all) break;
            }
            if (found && !all) break;
        }
    }
    return hits;
}

/** Career titles also answer to their head ("Volarisation Engine @ IBM Dev Day 2026" → "Volarisation Engine"). */
function titleNames(lookups) {
    const names = new Map(lookups.entity || []);
    for (const [name, domain] of lookups.entity || []) {
        for (const sep of CFG.routingTitleHeadSeparators || []) {
            const head = name.split(sep)[0].trim();
            if (head !== name && head.split(/\s+/).length >= (CFG.routingTitleHeadMinWords || 2) && !names.has(head)) {
                names.set(head, domain);
            }
        }
    }
    return names;
}

function scopeDomains(q) {
    const out = new Set();
    for (const [domain, words] of Object.entries(CFG.routingScopeWords || {})) {
        if (enabled(domain) && words.some(w => wordRe(w).test(q))) out.add(domain);
    }
    return out;
}

function contentKind(q) {
    const kinds = {};
    for (const [domain, words] of Object.entries(CFG.routingContentKindWords || {})) {
        if (words.some(w => wordRe(w).test(q))) kinds[domain] = true;
    }
    return kinds;
}

function result(mode, domains, extra = {}) {
    const list = [...domains].filter(enabled).sort();
    const domain = mode === 'single' ? list[0]
        : (mode === 'cross' || mode === 'bridge') ? CROSS_DOMAIN : SAFE_DEFAULT;
    const confident = !['discovery', 'clarify', ...NO_SEARCH_MODES].includes(mode);
    return { domain, confident, mode, domains: list, ...extra };
}

/**
 * @param {string} question
 * @param {object} lookups  buildRoutingLookups(...) for this asker
 * @param {{coverage?: (terms: string[]) => Promise<Record<string, boolean>|null>, resolvedPersons?: string[]}} [opts]
 *        coverage: per-domain "does the asker see anything on these terms" (gateway domain names); null = unavailable.
 *        resolvedPersons: people chosen in a clarifying question (only names in the asker's catalog are used);
 *        resolvedNodeIds: people chosen by node id (their own work domains are used).
 */
async function routeQuestion(question, lookups, opts = {}) {
    const q = String(question || '');
    // 0. Small talk (§4.5): the whole message is a greeting or thanks.
    if (isSmallTalk(q)) return result('small_talk', [], { roles: { subject: [], topic: [], container: [] }, domain_scores: {}, content_kind: null });
    // 0b. The whole message asks for the overview (S2-102 starter); before titles ("Cortex-Drive" is also a title).
    if (OVERVIEW_QUESTION_RE && OVERVIEW_QUESTION_RE.test(q)) return result('overview', [], { roles: { subject: [], topic: [], container: [] }, domain_scores: {}, content_kind: null });
    const titles = findAll(q, titleNames(lookups));
    // A shorter topic inside a longer title ("Software" in "Software Engineering Daily") is part of that title.
    const covers = (a, b) => a.start <= b.start && a.end >= b.end;
    const topicHits = findAll(q, lookups.topics || new Map())
        .filter(h => !titles.some(t => covers(t, h) && (t.end - t.start) > (h.end - h.start)));
    const persons = findAll(q, lookups.person || new Map());
    const scope = scopeDomains(q);
    const kinds = contentKind(q);

    // A name that is both a title and a topic is a topic unless the question uses a container word (rule 1).
    const overlaps = (a, b) => a.start < b.end && a.end > b.start;
    const isTopicToo = t => topicHits.some(h => covers(h, t));
    const titleOnly = titles.filter(t => !isTopicToo(t) || scope.has(t.value));
    // A person named inside a title ("Iceberg at Netflix and Beyond with Ryan Blue") is part of that title.
    const insideTitle = p => titles.some(t => overlaps(t, p));
    let subject = persons.filter(p => !insideTitle(p)).map(p => p.value);
    // A person chosen in a clarifying question (§4.5), already checked against the asker's visible catalog.
    const resolved = (opts.resolvedPersons || []).filter(n => [...(lookups.person || new Map()).values()].includes(n));
    if (resolved.length) subject = resolved;
    const outsideTitles = (re) => { const m = re.exec(q); return m && !titles.some(t => m.index < t.end && m.index + m[0].length > t.start); };
    if (!subject.length) {
        const part = (lookups.personPart || []).find(p => outsideTitles(p.pattern));
        if (part) subject = [part.name];
    }
    const shared = !subject.length && !resolved.length ? (lookups.personPartShared || []).find(p => outsideTitles(p.pattern)) : null;
    // A person picked by node id (two nodes can share a name) brings the work domains of THAT node, never the name-keyed pool.
    const pickedNodes = (lookups.people || []).filter(p => (opts.resolvedNodeIds || []).includes(p.node_id));
    const pickedNames = new Set(pickedNodes.map(p => p.name));
    const work = name => (pickedNames.has(name) ? [] : (lookups.personWork && lookups.personWork.get(name)) || []);
    const subjectDomains = new Set([...subject.flatMap(work), ...pickedNodes.flatMap(p => p.work_domains || [])]);
    const subjectWork = subject.length && WORK_RE && WORK_RE.test(q);
    const roles = { subject, topic: topicHits.map(t => t.value), container: titleOnly.filter(t => scope.has(t.value)).map(t => q.slice(t.start, t.end)) };
    const scores = {};
    const bump = (d, s) => { if (enabled(d)) scores[d] = Math.max(scores[d] || 0, s); };
    for (const d of Object.keys(kinds)) scores[d] = (scores[d] || 0) + SCORE.contentKind;
    const extra = () => ({ domain_scores: scores, roles, content_kind: Object.keys(kinds).sort()[0] || null });

    let coverageUnavailable = false;
    async function covered() {
        if (!topicHits.length || !opts.coverage) return new Set();
        // The words the asker used ("zero trust"), which also match the node's full name.
        const c = await opts.coverage(topicHits.map(t => q.slice(t.start, t.end)));
        if (c == null) { coverageUnavailable = true; return new Set(); }   // never read a failed check as "no data"
        // A domain the gateway searches but the check did not report (e.g. disabled there) is unknown, not empty.
        if (KNOWN_DOMAINS.filter(enabled).some(d => !(d in c))) coverageUnavailable = true;
        const out = new Set(Object.entries(c || {}).filter(([d, hit]) => hit && enabled(d)).map(([d]) => d));
        out.forEach(d => bump(d, SCORE.coverage));
        return out;
    }

    // 1. Bridge phrasing: the domains named by titles, people and scope words; topics only if nothing else.
    // A claim phrase ("was X influenced by Y", "X led to Y") is a bridge only with an anchor: a named person or a first-person
    // word. "What led to the 2008 crash" has none and stays a topical question (design 2026-12-15 §3.1a).
    // The direction rows and first-person words are tested on the title-masked question, the same string sides() splits.
    const qMasked = DIRECTION.maskSpans(q, titles.map(t => [t.start, t.end]));
    const anchorNow = subject.length > 0 || DIRECTION.hasFirstPerson(qMasked);
    // Phase R intent patterns on the raw question, every match: it counts when it lies wholly outside the catalog titles. A match
    // that only RUNS INTO a title (the topic word "design" / "platform" is in the title) counts when the match itself holds a
    // person anchor ("my", a named person), next to the bridge word. A match that starts inside a title never counts.
    const inTitle = i => titles.some(t => i >= t.start && i < t.end);
    const overlapsTitle = (a, b) => titles.some(t => a < t.end && b > t.start);
    // The anchor is looked for in the title-masked text of the match, and a shared name part settled by a clarify choice counts.
    const anchorIn = text => DIRECTION.hasFirstPerson(text) || findAll(text, lookups.person || new Map()).length > 0
        || (lookups.personPart || []).some(p => p.pattern.test(text))
        || (lookups.personPartShared || []).some(p => p.pattern.test(text) && p.names.some(n => resolved.includes(n)));
    const phaseRMatch = re => {
        const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
        for (const m of q.matchAll(g)) {
            if (inTitle(m.index)) continue;
            if (!overlapsTitle(m.index, m.index + m[0].length) || anchorIn(qMasked.slice(m.index, m.index + m[0].length))) return true;
        }
        return false;
    };
    const anchored = anchorNow && BRIDGE_ANCHORED_RE.some(re => re.test(qMasked));
    if (BRIDGE_BASE_RE.some(phaseRMatch) || BRIDGE_DIRECTION_RE.some(re => re.test(qMasked)) || anchored) {
        const named = new Set([...titleOnly.map(t => t.value), ...subjectDomains, ...scope]);
        titleOnly.forEach(t => bump(t.value, SCORE.title));
        // A topic that is also a title ("Apache Iceberg") names its source domain in a bridge question.
        titles.filter(isTopicToo).forEach(t => named.add(t.value));
        const domains = named.size ? named : await covered();
        return result('bridge', domains, extra());
    }
    // 2. Document structure.
    if (enabled(DOCUMENT) && DOCUMENT_STRUCTURE_RE.some(re => re.test(q))) {
        bump(DOCUMENT, SCORE.scope);
        return result('single', [DOCUMENT], extra());
    }
    // 3a. Ambiguous source (§4.5): one short name ("the BERT paper") matching two or more visible titles.
    const shortHits = (lookups.short || []).filter(x => x.pattern.test(q));
    const byShort = {};
    shortHits.forEach(x => { (byShort[x.matched] = byShort[x.matched] || new Map()).set(x.title || x.matched, x.domain); });
    const ambiguousShort = Object.values(byShort).find(m => m.size > 1);
    if (ambiguousShort && !titles.length) {
        return result('clarify', new Set(ambiguousShort.values()), {
            ...extra(),
            clarify: { question: 'Which one do you mean?', kind: 'source',
                       options: [...ambiguousShort.keys()].sort().map(t => ({ label: t, entity: { kind: 'source', name: t } })) },
        });
    }
    // 3. Ambiguous person → one clarifying question, options only from what the asker can see.
    if (shared) {
        const domains = new Set(shared.names.flatMap(work));
        const first = String(shared.key || shared.names[0].split(/\s+/)[0]).replace(/(^|\s)\p{L}/gu, c => c.toUpperCase());
        return result('clarify', domains, {
            ...extra(),
            clarify: {
                question: `Which ${first}?`,
                options: [...shared.names.map(n => ({ label: n, entity: { kind: 'person', name: n } })), { label: 'Both', entity: null }],
            },
        });
    }
    // 4. Explicit scope.
    if (scope.size) {
        const domains = new Set(scope);
        scope.forEach(d => bump(d, SCORE.scope));
        if (subjectWork && subjectDomains.has(CAREER)) { domains.add(CAREER); bump(CAREER, SCORE.subject); }
        return result(domains.size > 1 ? 'cross' : 'single', domains, extra());
    }
    // 5. A named person → their own work.
    if (subjectDomains.size) {
        const domains = subjectDomains.has(CAREER) ? new Set([CAREER]) : subjectDomains;
        domains.forEach(d => bump(d, SCORE.subject));
        return result(domains.size > 1 ? 'cross' : 'single', domains, extra());
    }
    // 6. Source titles.
    if (titleOnly.length) {
        const domains = new Set(titleOnly.map(t => t.value));
        domains.forEach(d => bump(d, SCORE.title));
        return result(domains.size > 1 ? 'cross' : 'single', domains, extra());
    }
    // 6b. Nothing from the graph named (§4.5): a person pronoun, an out-of-scope request, or an open "what's new".
    if (!topicHits.length) {
        if (PERSON_PRONOUN_RE && PERSON_PRONOUN_RE.test(q)) {
            const fromHistory = personFromHistory(opts.history, lookups);
            if (fromHistory) {
                return routeQuestion(question, lookups, { ...opts, resolvedPersons: [fromHistory], history: [] });
            }
            return result('clarify', [], { ...extra(), clarify: { question: 'Who do you mean? Name the person or source.', kind: 'pronoun', options: [] } });
        }
        const oos = OUT_OF_SCOPE.find(o => o.re.test(q));
        if (oos) return result('out_of_scope', [], { ...extra(), out_of_scope: oos.label });
        if (OPEN_DISCOVERY_RE && OPEN_DISCOVERY_RE.test(q)) return result('overview', [], extra());
    }
    // 7. Topics → coverage.
    if (topicHits.length) {
        const domains = await covered();
        if (domains.size) return result(domains.size > 1 ? 'cross' : 'single', domains, extra());
        if (coverageUnavailable) return result('discovery', [], { ...extra(), coverage_unavailable: true });
        return result('discovery', [], { ...extra(), no_data: true });
    }
    // 8. Nothing recognised.
    return result('discovery', [], extra());
}

/** What the browser sees of a routing v2 decision (no names the asker cannot open: roles come from their catalog). */
function routingSummary(r) {
    return { version: 'v2', mode: r.mode, domains: r.domains, roles: r.roles, ...(r.no_data ? { no_data: true } : {}),
             source: r.source || 'routing_v2' };   // 'system_one' when Jev changed the route (jev-wiring rev 3)
}
/** Clarify and "no data" answers (§4.5): no search, no LLM, never cached (no graph). */
const DISPLAY_DOMAIN = { professional: 'Career', podcast: 'Podcasts', website: 'Websites', document: 'Documents' };
const bullets = items => items.map(x => `- ${x}`).join('\n');

/** §4.5 overview answer, written by code from the permission-filtered overview (no LLM). */
function overviewAnswer(o, suggestions) {
    const parts = ["Here is what's in Cortex-Drive for you:"];
    if ((o.domains || []).length) {
        parts.push(bullets(o.domains.map(d => `**${DISPLAY_DOMAIN[d.domain] || d.domain}**: ${d.items} item${d.items === 1 ? '' : 's'}`
            + (d.top_topics.length ? ` — top topics: ${d.top_topics.join(', ')}` : ''))));
    }
    if ((o.recent_sources || []).length) parts.push('**Recently added or refreshed sources**\n' + bullets(o.recent_sources.map(x => `${x.title} (${String(x.date).slice(0, 10)})`)));
    if ((o.recent_episodes || []).length) parts.push('**Newest episodes**\n' + bullets(o.recent_episodes.map(x => `${x.title} (${String(x.date).slice(0, 10)})`)));
    if (suggestions.length) parts.push('**You could ask**\n' + bullets(suggestions));
    if (parts.length === 1) parts.push('Nothing is visible to you yet. Add a source, or ask someone to share one with you.');
    return parts.join('\n\n');
}

function routingV2EarlyResponse(r, fallbackSignal, { suggestions = [] } = {}) {
    const ask = suggestions.length ? `\n\nYou could ask:\n${bullets(suggestions)}` : '';
    if (r.mode === 'small_talk') {
        return { answer: `Hello! I answer from your organization's knowledge in Cortex-Drive.${ask}`, raw_data: null,
                 domain_signal: fallbackSignal, routing: routingSummary(r), suggestions };
    }
    if (r.mode === 'out_of_scope') {
        return { answer: `Cortex-Drive answers from your organization's knowledge; it can't ${r.out_of_scope}.${ask}`, raw_data: null,
                 domain_signal: fallbackSignal, routing: routingSummary(r), suggestions };
    }
    if (r.mode === 'clarify' && r.clarify) {
        return { answer: r.clarify.question, clarify: r.clarify, raw_data: null, domain_signal: r.domain || fallbackSignal,
                 routing: routingSummary(r) };
    }
    if (r.no_data) {
        const topics = r.roles.topic.length ? r.roles.topic.join(', ') : 'this question';
        return { answer: `No data found in Cortex-Drive for "${topics}".`, raw_data: null, domain_signal: fallbackSignal,
                 routing: routingSummary(r) };
    }
    return null;
}

/** The most recent person named in the conversation (full names from the asker's visible catalog only). */
function personFromHistory(history, lookups) {
    const names = [...((lookups.person && lookups.person.values()) || [])].sort((a, b) => b.length - a.length);
    for (const m of [...(history || [])].reverse()) {
        const text = typeof m.content === 'string' ? m.content : '';
        const hit = names.find(n => wordRe(n).test(text));
        if (hit) return hit;
    }
    return null;
}

/** S2-102 §3.4: the simple answers — pattern-detected, no search, no LLM, built only from what the asker can see. These run
 *  for everyone under ROUTING_EARLY_ANSWERS; the rest of routing v2 stays behind ROUTING_V2. */
const EARLY_ANSWER_MODES = new Set(['small_talk', 'out_of_scope', 'overview']);

module.exports = { EARLY_ANSWER_MODES, routeQuestion, routingSummary, routingV2EarlyResponse, overviewAnswer, findAll, wordRe, titleNames,
                   result, enabled, BRIDGE_RE, BRIDGE_ANCHORED_RE };
