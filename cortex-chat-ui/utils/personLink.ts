/**
 * Settings → Profile, "This is me" (design 2026-12-15 §3.2b, D-67a, D-68): payload checks only. The gateway decides which
 * person profiles may be linked (own node; the platform owner also a public one) and returns only those from the search.
 */
export type PersonChoice = { node_id: string; name: string; tier: string; short_id: string };
export type PersonLink = { linked: boolean; stale: boolean; person: PersonChoice | null };

export const SEARCH_MIN_CHARS = 2;   // mirrors cortex-gateway/config/user_person_link.json search_min_query_chars

function readChoice(p: any): PersonChoice | null {
    if (!p || typeof p.node_id !== 'string' || !p.node_id || typeof p.name !== 'string' || !p.name) return null;
    return { node_id: p.node_id, name: p.name, tier: typeof p.tier === 'string' ? p.tier : '', short_id: typeof p.short_id === 'string' ? p.short_id : '' };
}

export function readPersonLink(value: any): PersonLink {
    const person = value && value.linked === true ? readChoice(value.person) : null;
    return { linked: person !== null, stale: Boolean(value && value.stale === true), person };
}

export function readSearchResults(value: any): PersonChoice[] {
    return Array.isArray(value?.results) ? value.results.map(readChoice).filter((p: PersonChoice | null): p is PersonChoice => p !== null) : [];
}

/** "Name (Your organization, …a1b2c3)": two people with the same name are told apart. */
export const choiceLabel = (p: PersonChoice) => `${p.name} (${[p.tier, p.short_id ? `…${p.short_id}` : ''].filter(Boolean).join(', ')})`;
