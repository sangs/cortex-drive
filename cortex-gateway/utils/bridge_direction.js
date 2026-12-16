'use strict';
/**
 * Direction-aware bridge answers (design direction-aware-bridges-and-path-questions-design-2026-12-15 §3.1-§3.3).
 * Pure functions, no network, no model. A bridge question that claims a direction ("how did A influence B", "was B shaped
 * by A") is checked against what the graph records: the person P who learned from A (consumption role) and made B
 * (influenced role) = supported; the opposite = reverse; neither = topical only. Never asserts cause.
 *
 *   claimOf(question)                      → { claim, id, from, to } | null            (sides() in bridge_plan.js)
 *   resolvePerson(question, lookups, opts) → { status, person?, options? }              who "P" and "I" are (§3.2b)
 *   checkDirection({ sourceIds, targetIds, own, consumption }) → { outcome, a, b, relA, relB }   (§3.2)
 *   directionLine(direction, names)        → the premise sentence, from config only     (§3.3)
 * Roles come from config/relationship_sets.json DIRECTION_ROLES (generated from the registry): the MCP tool
 * person_work_items(mode) reads them, this module never lists relationship types.
 */
const DIRECTION = require('./bridge_direction_config');
const { sides, subjectsIn, itemNames, maskedByTitles } = require('./bridge_plan');

const OUTCOME = Object.freeze({
    supported: 'supported', reverse: 'reverse', neither: 'neither', unverifiable: 'unverifiable',
    noLink: 'no_link', ambiguous: 'ambiguous', samePerson: 'same_person', linkUnavailable: 'link_unavailable',
});
const PERSON_STATUS = Object.freeze({ person: 'person', none: 'none', noLink: 'no_link', ambiguous: 'ambiguous', twoPeople: 'two_people', unavailable: 'unavailable' });
const NEITHER_TOPICS = 'neither_topics';   // wording key: a side with no item has no recorded role

/** The claim in the question, or null when the phrasing states no direction (today's behaviour). */
function claimOf(question, lookups = null) {
    const q = String(question || '');
    const s = sides(q, lookups ? itemNames(lookups).names : null);
    return s && s.claim ? { claim: true, id: s.id, from: s.from, to: s.to } : null;
}

const titleCase = text => String(text).replace(/(^|\s)\p{L}/gu, c => c.toUpperCase());

/** The people one side of the question names: [{ names: string[] }] groups; a shared name part is one ambiguous group. */
function peopleIn(text, lookups, chosen) {
    const full = subjectsIn(text, lookups);
    if (full.length) return { names: full, shared: null };
    const shared = (lookups.personPartShared || []).find(p => p.pattern.test(text));   // { pattern, names, key: the matched variant }
    if (!shared) return { names: [], shared: null };
    const picked = shared.names.filter(n => chosen.has(n));
    return picked.length ? { names: picked, shared: null } : { names: [], shared };
}

/**
 * Who P is (§3.2b). Named person on either side; or "my / I / me" = the asker's linked Person (D-67a); two different people
 * → two_people; none → none (unverifiable); first person without a link → no_link; a name part several visible people
 * share, not settled by a clarify choice → ambiguous with the options.
 * @param {{askerPerson?: {status: string, node_id?: string, name?: string}, chosenPersons?: string[]}} [opts]
 */
function resolvePerson(question, lookups, opts = {}) {
    const q = String(question || '');
    const s = sides(q, itemNames(lookups).names);
    if (!s) return { status: PERSON_STATUS.none };
    const chosen = new Set(opts.chosenPersons || []);
    const texts = [q.slice(s.from[0], s.from[1]), q.slice(s.to[0], s.to[1])];
    const sidesPeople = texts.map(t => peopleIn(t, lookups, chosen));
    const ambiguous = sidesPeople.map(p => p.shared).find(Boolean);
    if (ambiguous) {
        return { status: PERSON_STATUS.ambiguous, options: ambiguous.names, first: titleCase(ambiguous.key || ambiguous.names[0].split(/\s+/)[0]) };
    }
    const named = [...new Set(sidesPeople.flatMap(p => p.names))];
    const masked = maskedByTitles(q, lookups);
    const firstPerson = [[s.from, 0], [s.to, 1]].some(([span]) => DIRECTION.hasFirstPerson(masked.slice(span[0], span[1])));
    const askerStatus = opts.askerPerson && opts.askerPerson.status;
    const asker = askerStatus === 'linked' ? opts.askerPerson : null;
    if (firstPerson && askerStatus === 'unavailable') return { status: PERSON_STATUS.unavailable };
    if (firstPerson && !asker) return { status: PERSON_STATUS.noLink };
    // People are keyed by node id (two Person nodes can share a name). The asker is only ever asker.node_id; a named person is
    // resolved by name and must map to exactly one node, otherwise the question cannot be answered for sure (unverifiable).
    const candidates = new Map();
    for (const n of named) {
        const ids = (lookups.personIds && lookups.personIds.get(n)) || [];
        if (ids.length !== 1) return { status: PERSON_STATUS.none };
        candidates.set(ids[0], { name: n, ids, asker: false });
    }
    if (firstPerson && asker) candidates.set(asker.node_id, { name: asker.name, ids: [asker.node_id], asker: true });
    if (candidates.size > 1) return { status: PERSON_STATUS.twoPeople };
    if (!candidates.size) return { status: PERSON_STATUS.none };
    return { status: PERSON_STATUS.person, person: [...candidates.values()][0] };
}

const relsOf = (rows, id) => (rows.get(id) || []).join(', ');
const indexRows = items => new Map((items || []).map(i => [i.node_id, i.rel_types || []]));

/**
 * Which direction the graph supports (§3.2), by node id. A = the items on the claimed influencer side, B = on the influenced
 * side; `own` / `consumption` = the two person_work_items reads for the same person (arrays of {node_id, rel_types}).
 * supported: P learned from an A item and made a B item (the same item on both sides counts); reverse: the opposite.
 * A side with no items (a topic, or nothing found) has no recorded role → neither with the topics wording.
 */
function checkDirection({ sourceIds, targetIds, own, consumption }) {
    const A = [...new Set((sourceIds || []).filter(Boolean))];
    const B = [...new Set((targetIds || []).filter(Boolean))];
    if (!A.length || !B.length) return { outcome: OUTCOME.neither, wording: NEITHER_TOPICS };
    const ownRows = indexRows(own);
    const consRows = indexRows(consumption);
    const learnedA = A.filter(id => consRows.has(id));
    const madeB = B.filter(id => ownRows.has(id));
    if (learnedA.length && madeB.length) {
        return { outcome: OUTCOME.supported, a: learnedA[0], b: madeB[0], relA: relsOf(consRows, learnedA[0]), relB: relsOf(ownRows, madeB[0]) };
    }
    const madeA = A.filter(id => ownRows.has(id));
    const learnedB = B.filter(id => consRows.has(id));
    if (madeA.length && learnedB.length) {
        return { outcome: OUTCOME.reverse, a: madeA[0], b: learnedB[0], relA: relsOf(ownRows, madeA[0]), relB: relsOf(consRows, learnedB[0]) };
    }
    // One person made items on both sides (own work → own work): the graph cannot say which way influence runs, and
    // must not deny it either. Only when no person links the sides is "no evidence in either direction" said.
    if (madeA.length && madeB.length) return { outcome: OUTCOME.samePerson };
    return { outcome: OUTCOME.neither, wording: OUTCOME.neither };
}

const fill = (template, vars) => template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? `{${k}}` : vars[k]));

/**
 * The premise sentence for a direction decision, from config/bridge_direction.json only. `names` = { a, b } display names of
 * the items checkDirection picked (taken from tool results); `person` = { name, asker }. Never a causal phrase.
 */
function directionLine(direction, names = {}, person = null) {
    const W = DIRECTION.wording;
    const key = direction.wording || direction.outcome;
    const template = W[key];
    if (!template) throw new Error(`no wording for direction outcome ${key}`);
    const personText = person ? fill(person.asker ? W.person_linked : W.person_named, { person: person.name }) : '';
    return fill(template, { person: personText, a: names.a, b: names.b, rel_a: direction.relA, rel_b: direction.relB });
}

module.exports = { claimOf, resolvePerson, checkDirection, directionLine, OUTCOME, PERSON_STATUS, NEITHER_TOPICS };
