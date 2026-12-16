'use strict';
/**
 * The people a browser picked in earlier clarifying questions (design 2026-12-15 §3.2b): ONE helper for routing (resolvedPersons)
 * and bridge mode. A choice names people by name (kind 'person': name / names; person_name / person_names carried on later
 * options) or by node id (kind 'person_node': node_id; person_node_id / person_node_ids). Only people the asker can open are
 * kept (AP-30). The lists are capped (config clarify_picks_max); a longer list is a PicksError (the route answers 400). The
 * visible name and id sets are built once per lookups object (one per request).
 */
const { CLARIFY_PICKS_MAX } = require('./user_person_link');

const CAPPED_PICK_KEYS = Object.freeze(['names', 'person_names', 'person_node_ids']);   // lists a browser can make arbitrarily long

class PicksError extends Error {
    constructor(message) { super(message); this.status = 400; }
}
const VISIBLE = new WeakMap();
function visibleOf(lookups) {
    if (!VISIBLE.has(lookups)) {
        const people = lookups.people || [];
        VISIBLE.set(lookups, { names: new Set((lookups.person && [...lookups.person.values()]) || []), ids: new Set(people.map(p => p.node_id)),
                               nameOfId: new Map(people.map(p => [p.node_id, p.name])) });
    }
    return VISIBLE.get(lookups);
}
const strings = list => (Array.isArray(list) ? list : []).filter(x => typeof x === 'string');

/** @returns {{names: string[], nodeIds: string[]}} @throws {PicksError} when a carried list is longer than the cap */
function resolvePersonPicks(choice, lookups) {
    if (!choice || typeof choice !== 'object') return { names: [], nodeIds: [] };
    assertPicksWithinCap(choice);
    const vis = visibleOf(lookups);
    // kind person: every listed name must be visible (all or nothing, as before); carried names: the visible ones.
    const direct = choice.kind === 'person' ? (Array.isArray(choice.names) ? choice.names : [choice.name]) : [];
    const directOk = direct.length && direct.every(n => typeof n === 'string' && vis.names.has(n)) ? direct : [];
    const carried = [choice.person_name, ...strings(choice.person_names)].filter(n => typeof n === 'string' && vis.names.has(n));
    const nodeIds = [...new Set([choice.kind === 'person_node' ? choice.node_id : null, choice.person_node_id, ...strings(choice.person_node_ids)]
        .filter(id => typeof id === 'string' && vis.ids.has(id)))];
    // A node pick implies its name: always unioned with the name picks (a name pick and a node pick are different people).
    const names = [...new Set([...directOk, ...carried, ...nodeIds.map(id => vis.nameOfId.get(id))])];
    return { names, nodeIds };
}

/** The cap check alone (no lookups needed): called where the request body is read. @throws {PicksError} */
function assertPicksWithinCap(choice) {
    if (!choice || typeof choice !== 'object') return;
    for (const key of CAPPED_PICK_KEYS) {
        if (Array.isArray(choice[key]) && choice[key].length > CLARIFY_PICKS_MAX) throw new PicksError(`at most ${CLARIFY_PICKS_MAX} people can be carried in a choice`);
    }
}

module.exports = { resolvePersonPicks, assertPicksWithinCap, PicksError, CAPPED_PICK_KEYS };
