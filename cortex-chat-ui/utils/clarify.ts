// Clarifying questions from the gateway (routing v2, cross-domain design 2026-11-09 §4.5). The gateway decides when to
// ask and offers only people or items the user can see; the browser renders the options and sends the choice back. The
// gateway re-checks the choice against the user's visible catalog, so nothing here is trusted.
// Items (kind 'source'): "Which item should the connection start from?" in bridge questions (design 2026-11-13 §9 step 3).
// Kinds (kind 'source_kind'): a kind word with several meanings ("article"), "Which kind … ?" (design 2026-11-13 §13.3).
// Picks made in earlier clarifying questions travel on every later option (person_name(s), person_node_id(s)), so the gateway
// never asks about the same person twice; the browser only passes them back.
export type ClarifyCarry = { person_name?: string; person_names?: string[]; person_node_id?: string; person_node_ids?: string[] };
export type ClarifyEntity = ({ kind: 'person'; name: string } | { kind: 'person_node'; node_id: string }
    | { kind: 'source'; name: string; node_id: string } | { kind: 'source_kind'; domain: string }) & ClarifyCarry;
export type ClarifyOption = { label: string; entity: ClarifyEntity | null };
export type Clarify = { question: string; options: ClarifyOption[]; kind?: string };
export type ClarifyChoice = ({ kind: 'person'; name?: string; names?: string[] } | { kind: 'person_node'; node_id: string }
    | { kind: 'source'; node_id: string } | { kind: 'source_kind'; domain: string }) & ClarifyCarry;

/** The picks carried by an option, passed through unchanged (only the known fields, only strings). */
function carryOf(e: ClarifyCarry): ClarifyCarry {
    const out: ClarifyCarry = {};
    if (typeof e.person_name === 'string') out.person_name = e.person_name;
    if (typeof e.person_node_id === 'string') out.person_node_id = e.person_node_id;
    if (Array.isArray(e.person_names)) out.person_names = e.person_names.filter(n => typeof n === 'string');
    if (Array.isArray(e.person_node_ids)) out.person_node_ids = e.person_node_ids.filter(n => typeof n === 'string');
    return out;
}

/** The choice to send for an option: one item, one person, or every listed person for "Both" (entity null). */
export function clarifyChoiceFor(option: ClarifyOption, clarify: Clarify): ClarifyChoice | null {
    const e = option.entity;
    if (e?.kind === 'source') return e.node_id ? { kind: 'source', node_id: e.node_id, ...carryOf(e) } : null;
    if (e?.kind === 'source_kind') return e.domain ? { kind: 'source_kind', domain: e.domain, ...carryOf(e) } : null;
    if (e?.kind === 'person_node') return e.node_id ? { kind: 'person_node', node_id: e.node_id, ...carryOf(e) } : null;
    if (e) return { kind: 'person', name: e.name, ...carryOf(e) };
    const names = clarify.options.map(o => (o.entity?.kind === 'person' ? o.entity.name : undefined)).filter((n): n is string => !!n);
    return names.length ? { kind: 'person', names } : null;
}

/** A clarify payload from the gateway, or null when malformed. */
export function readClarify(value: unknown): Clarify | null {
    const v = value as Clarify;
    if (!v || typeof v.question !== 'string' || !Array.isArray(v.options) || !v.options.length) return null;
    return v.options.every(o => o && typeof o.label === 'string') ? v : null;
}
