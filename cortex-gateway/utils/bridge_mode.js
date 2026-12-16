'use strict';
/**
 * Bridge mode without a model (bridge-pipeline-without-model-design-2026-11-13.md §4.2, §9 step 3).
 *
 * For a routing v2 bridge question, behind BRIDGE_PLAN = off | owner | true:
 *   1. whose items: when the from-side names a person, their own items (MCP person_work_items);
 *   2. plan: sources and target in code (utils/bridge_plan.js) — or one clarifying question, or no source;
 *   3. one connect_knowledge_on_demand per source, by node id, in parallel, each with its own deadline;
 *   4. the graph is the bridge chains only (virtual-link endpoints; grouping sections dropped), and the answer is
 *      written by code from the same chains (utils/bridge_section.js). No LLM call anywhere (Invariant 11).
 * Invariant 5: nothing is written; virtual links live only in the returned graph. Invariant 6: tool results never reach
 * a model. Every tool call carries the asker's identity; the MCP security clause applies on every hop (AP-30).
 */
const LIMITS = require('../config/bridge_plan.json');
const { isFatalToolError } = require('./user_errors');   // a graph outage ends the request (S2-90)
const { planBridge, ownershipRequest, resolveBridgeSourceChoice, resolveBridgeKindChoice, KIND_LABELS_BY_DOMAIN, maskedByTitles, BRIDGE_PLAN_CLARIFY_MAX_OPTIONS } = require('./bridge_plan');
const { WORDING_KEY, fill, claimOf, resolvePerson, checkDirection, directionLine, OUTCOME, PERSON_STATUS } = require('./bridge_direction');
const { resolveClarifyChoice } = require('./domain_coverage');
const DIRECTION_CFG = require('./bridge_direction_config');
const PERSON_LINK_CFG = require('../config/user_person_link.json');
if (!Number.isInteger(PERSON_LINK_CFG.same_name_clarify_max_options) || PERSON_LINK_CFG.same_name_clarify_max_options < 1) {
    throw new Error('[user_person_link.json] same_name_clarify_max_options must be a positive integer');   // boot check: fail loudly
}
const { bridgesFromConnectResult, notesFromConnectResult, bridgeModeAnswer, dropGroupingBridges,
        groupingIdsFromConnectResult } = require('./bridge_section');

const BRIDGE_PLAN_SOURCE_DEADLINE_MS = LIMITS.source_deadline_ms;
const BRIDGE_TOOL = 'connect_knowledge_on_demand';
const OWNERSHIP_TOOL = 'person_work_items';
const WORK_MODE = { ownWork: 'own_work', consumption: 'consumption' };   // MCP person_work_items modes (domain_registry.PERSON_WORK_MODES)
const PERSON_CLARIFY_KIND = 'bridge_person';
const SOURCE_DID_NOT_COMPLETE_NOTE = name => `The search from "${name}" did not complete; its connections are not shown.`;
const STATUS = { searching: 'searching', found: 'found', none: 'none', error: 'error', timeout: 'timeout' };

// BRIDGE_PLAN = off (default) | owner (the platform owner only) | true (everyone). Applies only where routing v2 runs.
function bridgePlanMode(value) {
    return ['owner', 'true'].includes(value) ? value : 'off';
}
const bridgePlanFor = (mode, isOwnerUser) => mode === 'true' || (mode === 'owner' && Boolean(isOwnerUser));

const withDeadline = (promise, ms) => {
    let timer;
    return Promise.race([
        promise.finally(() => clearTimeout(timer)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('deadline')), ms); }),
    ]);
};

/** nodes / links / virtual_links merged by id (first copy wins), like the tool loop's mergeGraphData. */
function mergeGraphs(results) {
    const graph = { nodes: [], links: [], virtual_links: [] };
    const nodeIds = new Set();
    const linkKeys = new Set();
    const key = l => `${l.source}|${l.target}|${l.type || ''}`;
    for (const r of results) {
        for (const n of r.nodes || []) {
            const id = n.id || n.element_id || n.name;
            if (id && !nodeIds.has(id)) { nodeIds.add(id); graph.nodes.push(n); }
        }
        for (const field of ['links', 'virtual_links']) {
            for (const l of r[field] || []) {
                if (!linkKeys.has(key(l))) { linkKeys.add(key(l)); graph[field].push(l); }
            }
        }
    }
    return graph;
}

/** Only the bridge participants reach the browser; no bridge → an empty canvas (same rule as the tool-loop path). */
function keepBridgeParticipants(graph) {
    if (!graph.virtual_links.length) return { nodes: [], links: [], virtual_links: [] };
    const ids = new Set(graph.virtual_links.flatMap(l => [l.source, l.target]));
    return {
        nodes: graph.nodes.filter(n => ids.has(n.element_id || n.id || n.name)),
        links: graph.links.filter(l => ids.has(l.source) && ids.has(l.target)),
        virtual_links: graph.virtual_links,
    };
}

const fillFirst = (template, first) => template.replace('{first}', first);
const unique = list => [...new Set(list.filter(Boolean))];

/**
 * The direction verdict for a claimed direction (design 2026-12-15 §3.2): two read-only person_work_items calls for the same
 * person (own work, consumption), then the pure check on node ids. Any failure is `unverifiable`, never a guess.
 * @returns {Promise<{outcome: string, premise: string, personId?: string}>}
 */
async function decideDirection({ claim, who, plan, bridges, lookups, callTool, deadlineMs }) {
    const wording = key => ({ outcome: key, premise: directionLine({ outcome: key }) });
    if (who.status === PERSON_STATUS.noLink) return wording(OUTCOME.noLink);
    // The link could not be checked (a transient failure): say so, and the answer is never cached (AP-22).
    if (who.status === PERSON_STATUS.unavailable) return { ...wording(OUTCOME.linkUnavailable), uncacheable: true };
    if (who.status === PERSON_STATUS.twoPeople) return { outcome: OUTCOME.unverifiable, premise: directionLine({ outcome: OUTCOME.unverifiable, wording: WORDING_KEY.ambiguousBothPeople }) };
    if (who.status !== PERSON_STATUS.person) return wording(OUTCOME.unverifiable);
    const labels = unique(Object.values(KIND_LABELS_BY_DOMAIN).flat()).sort();
    const read = async mode => {
        const r = await withDeadline(callTool(OWNERSHIP_TOOL, { person_node_ids: who.person.ids, labels, mode }), deadlineMs);
        if (!r || r.error || !Array.isArray(r.items)) throw new Error('read failed');
        return r.items;
    };
    let own; let consumption;
    try {
        [own, consumption] = await Promise.all([read(WORK_MODE.ownWork), read(WORK_MODE.consumption)]);
    } catch (e) {
        if (isFatalToolError(e)) throw e;
        return wording(OUTCOME.unverifiable);
    }
    const sourceIds = plan.sources.map(s => s.node_id);
    const targetIds = plan.target ? [plan.target.node_id] : unique(bridges.map(b => b.toId));
    const checked = checkDirection({ sourceIds, targetIds, own, consumption });
    const nameOf = new Map([...plan.sources.map(s => [s.node_id, s.name]), ...(plan.target ? [[plan.target.node_id, plan.target.name]] : []),
        ...bridges.flatMap(b => [[b.toId, b.to], [b.fromId, b.from]])]);
    const names = { a: nameOf.get(checked.a), b: nameOf.get(checked.b) };
    return { outcome: checked.outcome, personId: who.person.ids[0], premise: directionLine(checked, names, who.person) };
}

/**
 * @param {object} p
 * @param {string} p.question
 * @param {object} p.lookups        routing lookups for this asker (AP-30)
 * @param {object} [p.clarifyChoice] the browser's clarify_choice
 * @param {(tool: string, args: object) => Promise<object>} p.callTool  parsed tool JSON (may be {error}); asker's identity
 * @param {(e: object) => void} [p.onProgress]
 * @param {number} [p.deadlineMs]
 * @returns {Promise<{kind: 'answer', answer, graph, bridges, failedSources, plan}
 *                   | {kind: 'clarify', clarify} | {kind: 'no_source'}>}
 */
async function runBridgeMode({ question, lookups, clarifyChoice, callTool, onProgress = () => {},
                               deadlineMs = BRIDGE_PLAN_SOURCE_DEADLINE_MS, askerPerson = null }) {
    // A picked item, or a picked kind for a shared kind word (design §13.3 step e; re-checked by the planner).
    let chosenPersons = resolveClarifyChoice(clarifyChoice, lookups);   // names the asker can open (AP-30)
    // A name-part pick travels with later clarifying questions too (person_name on their options), like a node pick below.
    if (!chosenPersons.length && clarifyChoice && typeof clarifyChoice.person_name === 'string') {
        chosenPersons = resolveClarifyChoice({ kind: 'person', name: clarifyChoice.person_name }, lookups);
    }
    // A person picked by node id (two people share a name) must be one the asker can open.
    // The pick travels with later clarifying questions (person_node_id on their options), so the asker is never asked twice.
    const pickedPerson = clarifyChoice && clarifyChoice.kind === 'person_node' ? clarifyChoice.node_id : (clarifyChoice && clarifyChoice.person_node_id);
    const chosenNodeIds = typeof pickedPerson === 'string' && (lookups.people || []).some(p => p.node_id === pickedPerson) ? [pickedPerson] : [];
    if (!chosenPersons.length && chosenNodeIds.length) chosenPersons = [(lookups.people.find(p => p.node_id === chosenNodeIds[0]) || {}).name].filter(Boolean);
    const opts = { resolvedSources: resolveBridgeSourceChoice(clarifyChoice, lookups), kindChoice: resolveBridgeKindChoice(clarifyChoice),
                   askerPerson, chosenPersons, chosenNodeIds };
    // Direction (design 2026-12-15 §3.2b): who P is, before the plan. A name part several visible people share is one question
    // here (routing returns before its own person clarify for a bridge question, review 3 B2); the choice comes back as
    // clarifyChoice {kind: 'person'} and settles the name deterministically.
    const claim = claimOf(question, lookups);
    const who = resolvePerson(question, lookups, { askerPerson, chosenPersons, chosenNodeIds });   // every bridge question: same-name pick or clarify
    // A later clarify step (source, kind) already answered without a person pick: a question without a claim goes on with every
    // same-name node rather than asking "which person?" again; a claim needs one person and still asks.
    const laterStep = opts.resolvedSources.length > 0 || Boolean(opts.kindChoice);
    if (who.status === PERSON_STATUS.ambiguous && !(laterStep && !claim && !chosenNodeIds.length)) {
        const options = who.optionEntries
            ? who.optionEntries.map(o => ({ label: fill(DIRECTION_CFG.wording.ambiguous_person_label, o), entity: { kind: 'person_node', node_id: o.node_id } }))
            : who.options.map(n => ({ label: n, entity: { kind: 'person', name: n } }));
        options.sort((a, b) => a.label.localeCompare(b.label) || JSON.stringify(a.entity).localeCompare(JSON.stringify(b.entity)));   // deterministic
        // Same-name people (node entries) are all listed: they cannot be told apart by typing. Only shared name PARTS are capped.
        // Same-name people are all listed (typing cannot tell them apart); above a validated cap the answer says so, with no hint
        // the code cannot honour. Shared name PARTS are capped by the plan's clarify limit and say to type the full name.
        if (who.optionEntries && options.length > PERSON_LINK_CFG.same_name_clarify_max_options) {
            return { kind: 'clarify', clarify: { question: DIRECTION_CFG.wording.clarify_too_many_same_name, kind: PERSON_CLARIFY_KIND, options: [] } };
        }
        const cap = who.optionEntries ? options.length : BRIDGE_PLAN_CLARIFY_MAX_OPTIONS;
        const truncated = options.length > cap;
        options.splice(cap);
        const note = truncated ? ` ${fill(DIRECTION_CFG.wording.clarify_truncated_note, { shown: options.length })}` : '';   // never a silent drop
        return { kind: 'clarify', clarify: { question: fillFirst(DIRECTION_CFG.wording.ambiguous_question, who.first) + note, kind: PERSON_CLARIFY_KIND, options } };
    }
    // One same-name person picked by work domain: plan and direction use the same node.
    if (who.status === PERSON_STATUS.person && !who.person.asker) opts.chosenNodeIds = [...new Set([...opts.chosenNodeIds, ...who.person.ids])];
    const own = opts.resolvedSources.length ? null : ownershipRequest(question, lookups, opts);
    if (own) {
        try {
            const r = await withDeadline(callTool(OWNERSHIP_TOOL, { person_node_ids: own.person_ids, labels: own.labels }), deadlineMs);
            if (!r || r.error || !Array.isArray(r.items)) opts.ownershipFailed = true;
            else opts.ownedIds = new Set(r.items.map(i => i.node_id));
        } catch (e) {
            if (isFatalToolError(e)) throw e;
            opts.ownershipFailed = true;
        }
    }
    const plan = planBridge(question, lookups, opts);
    if (plan.kind === 'clarify' && (chosenNodeIds.length || chosenPersons.length)) {   // carry the pick into the next question's options
        for (const o of plan.clarify.options) {   // both picks, so neither person question comes back
            o.entity = { ...o.entity, ...(chosenNodeIds.length ? { person_node_id: chosenNodeIds[0] } : {}), ...(chosenPersons.length ? { person_name: chosenPersons[0] } : {}) };
        }
    }
    if (plan.kind !== 'plan') return plan;

    const base = plan.target ? { target_node_name: plan.target.name } : { target_domains: plan.target_domains };
    const runs = await Promise.all(plan.sources.map(async source => {
        onProgress({ domain: source.node_id, label: source.name, status: STATUS.searching, count: 0 });
        try {
            const parsed = await withDeadline(callTool(BRIDGE_TOOL, { ...base, source_node_id: source.node_id, query_context: question }), deadlineMs);
            if (!parsed || parsed.error) {
                onProgress({ domain: source.node_id, label: source.name, status: STATUS.error, count: 0 });
                return { source, status: STATUS.error, parsed: null };
            }
            const chains = bridgesFromConnectResult(parsed).length;
            onProgress({ domain: source.node_id, label: source.name, status: chains ? STATUS.found : STATUS.none, count: chains });
            return { source, status: chains ? STATUS.found : STATUS.none, parsed };
        } catch (e) {
            if (isFatalToolError(e)) throw e;
            const status = e.message === 'deadline' ? STATUS.timeout : STATUS.error;
            onProgress({ domain: source.node_id, label: source.name, status, count: 0 });
            return { source, status, parsed: null };
        }
    }));

    const done = runs.filter(r => r.parsed);
    const failed = runs.filter(r => !r.parsed);
    const bridges = done.flatMap(r => bridgesFromConnectResult(r.parsed));
    const notes = [...plan.notes, ...done.flatMap(r => notesFromConnectResult(r.parsed)),
                   ...failed.map(r => SOURCE_DID_NOT_COMPLETE_NOTE(r.source.name))];
    const grouping = new Set(done.flatMap(r => groupingIdsFromConnectResult(r.parsed)));
    const merged = mergeGraphs(done.map(r => r.parsed));
    // The graph shows the same connections the answer lists (grouping sections are in neither).
    dropGroupingBridges(merged, grouping);
    const graph = keepBridgeParticipants(merged);
    const direction = claim && bridges.length ? await decideDirection({ claim, who, plan, bridges, lookups, callTool, deadlineMs }) : null;
    // A failed link lookup behind a "my / I" question is always said, whether or not a claim was made or a bridge was found.
    const linkDown = Boolean(askerPerson && askerPerson.status === 'unavailable') && DIRECTION_CFG.hasFirstPerson(maskedByTitles(question, lookups));
    const premise = direction ? direction.premise : (linkDown ? directionLine({ outcome: OUTCOME.linkUnavailable, wording: bridges.length ? undefined : WORDING_KEY.linkUnavailableNoChains }) : '');
    const answer = bridgeModeAnswer({ bridges, notes, failed: failed.length > 0 && !done.length, premise });
    return { kind: 'answer', answer, graph, bridges, failedSources: failed.map(r => r.source.name), plan,
             results: done.map(r => r.parsed),
             direction: claim ? { claim: claim.id, outcome: direction ? direction.outcome : OUTCOME.neither,
                                  person_id: direction && direction.personId ? direction.personId : null } : null,
             uncacheable: Boolean((direction && direction.uncacheable) || linkDown) };
}

module.exports = { runBridgeMode, decideDirection, PERSON_CLARIFY_KIND, WORK_MODE, bridgePlanMode, bridgePlanFor, mergeGraphs, keepBridgeParticipants,
    BRIDGE_PLAN_SOURCE_DEADLINE_MS, SOURCE_DID_NOT_COMPLETE_NOTE };
