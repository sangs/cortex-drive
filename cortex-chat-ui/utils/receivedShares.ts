/**
 * "Shared with me" (design shared-with-me-view-design-2026-12-11, Revision 3/3.1): pure helpers for the Settings tab, the
 * dashboard deep links (?share=, ?ask=&node=) and the "N new" badge. Everything read from a URL or a gateway response is
 * validated here; nothing free-text ever travels in a URL, and the only redirect target is the dashboard.
 */
export interface SharedItem {
    grantId: string;
    nodeId: string;
    title: string;
    type: string;
    description: string;
    nodeCount: number;
    sharedBy: string;
    sharedAt: string;
    receivedAt?: string;   // when it reached THIS user (a later group join counts); the badge and "seen" use it, older gateways omit it
    expiresAt: string | null;
    via: { direct?: boolean; group?: string };
    questions: string[];
}

/** The Sharing & Access tab id and its link: ONE definition for the page, the dashboard link and the tests. */
export const SHARED_WITH_ME_TAB = 'shared-with-me';
export const SHARING_PATH = '/settings/sharing';
export const sharedWithMeHref = (): string => `${SHARING_PATH}?tab=${SHARED_WITH_ME_TAB}`;

export const DASHBOARD_PATH = '/dashboard';   // the only place a deep link opens
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPE_RE = /^[A-Za-z]{1,40}$/;
const ASK_RE = /^([A-Za-z]{1,40})\.(\d{1,2})$/;

/** A dashboard deep link that draws a graph from a gateway path (one helper reads ?transfer= and ?share=). */
export type DeepLink =
    | { kind: 'transfer'; transferId: string; sourceId: string | null }
    | { kind: 'share'; grantId: string };

/** Open a received share: /dashboard?share=<grantId>. */
export function shareOpenHref(grantId: string): string {
    return UUID.test(grantId) ? `${DASHBOARD_PATH}?${new URLSearchParams({ share: grantId }).toString()}` : DASHBOARD_PATH;
}

/** Ask suggested question #index of an item: /dashboard?ask=<Type>.<index>&node=<nodeId>. No question text in the URL. */
export function askHref(item: Pick<SharedItem, 'type' | 'nodeId'>, index: number): string {
    if (!TYPE_RE.test(item.type) || !UUID.test(item.nodeId) || !Number.isInteger(index) || index < 0 || index > 99) return DASHBOARD_PATH;
    return `${DASHBOARD_PATH}?${new URLSearchParams({ ask: `${item.type}.${index}`, node: item.nodeId }).toString()}`;
}

/** ?share= : a uuid only, else null. */
export function readShareParam(search: string): string | null {
    const v = new URLSearchParams(search || '').get('share') || '';
    return UUID.test(v) ? v : null;
}

/** ?ask=<Type>.<index>&node=<uuid>, validated; anything else is null (dropped, the plain dashboard opens). */
export function readAskParams(search: string): { type: string; index: number; nodeId: string } | null {
    const q = new URLSearchParams(search || '');
    const m = ASK_RE.exec(q.get('ask') || '');
    const nodeId = q.get('node') || '';
    if (!m || !UUID.test(nodeId)) return null;
    return { type: m[1], index: Number(m[2]), nodeId };
}

/** The question for a validated ask link: the item's own server-built question, only when the item is in the caller's list. */
export function questionForAsk(items: SharedItem[], ask: { type: string; index: number; nodeId: string }): string | null {
    const item = items.find(i => i.nodeId === ask.nodeId && i.type === ask.type);
    const q = item && item.questions[ask.index];
    return typeof q === 'string' && q.trim() ? q : null;
}

/** The gateway path a deep link draws its graph from. */
export function graphPathFor(link: DeepLink): string {
    if (link.kind === 'transfer') {
        return `/api/transfers/${encodeURIComponent(link.transferId)}/graph${link.sourceId ? `?source=${encodeURIComponent(link.sourceId)}` : ''}`;
    }
    return `/api/share/received/${encodeURIComponent(link.grantId)}/view`;
}

/** "N new" label, empty when nothing is new. */
export function badgeLabel(n: number): string {
    return Number.isInteger(n) && n > 0 ? `${n > 99 ? '99+' : n} new` : '';
}

/** The summary response, validated: anything malformed counts as nothing. */
export function readSummary(v: unknown): { new: number; total: number } {
    const o = (v && typeof v === 'object' ? v : {}) as { new?: unknown; total?: unknown };
    const int = (x: unknown) => (Number.isInteger(x) && (x as number) >= 0 ? (x as number) : 0);
    return { new: int(o.new), total: int(o.total) };
}

/** The note under an opened share: how many are hidden or beyond the cap. Empty when the whole share is shown. */
export function viewNote(v: { shared?: unknown; visible?: unknown; unreadRoots?: unknown; total?: unknown; capped?: unknown; nodes?: unknown[] }): string {
    const shown = Array.isArray(v.nodes) ? v.nodes.length : 0;
    const parts: string[] = [];
    const shared = Number(v.shared), visible = Number(v.visible), total = Number(v.total);
    const unread = Number.isFinite(Number(v.unreadRoots)) ? Number(v.unreadRoots) : 0;
    if (v.capped === true) {
        // "of M" only when M is known to be larger than what is shown; otherwise say more is not shown.
        parts.push(Number.isFinite(total) && total > shown ? `Showing ${shown} of ${total} items. Open a part of it to see more.`
            : `Showing ${shown} items; more are not shown. Open a part of it to see more.`);
    }
    // Hidden or deleted = shared minus the roots still visible minus the roots that were not read at all.
    if (Number.isFinite(shared) && Number.isFinite(visible)) {
        const gone = shared - visible - unread;
        if (gone > 0) parts.push(`${gone} shared ${gone === 1 ? 'item is' : 'items are'} no longer available.`);
    }
    // Honest wording: part of the share was not loaded; it does not claim more is visible.
    if (unread > 0) parts.push('Part of this share could not be loaded here.');
    return parts.join(' ');
}

/** The timestamp the Shared-with-me tab reports as seen: the newest arrival the loaded list showed (not "now"), or null. */
export function seenUpTo(items: SharedItem[]): string | null {
    const times = items.map(i => new Date(i.receivedAt || i.sharedAt).getTime()).filter(Number.isFinite);
    return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

// ── Table: search, sort, group (Settings → Sharing & Access → Shared with me) ───────────────────────────────────────

export type SortKey = 'newest' | 'expiring' | 'sharer';
export type GroupKey = 'none' | 'sharer' | 'group';

export const viaLabel = (i: SharedItem): string => (i.via.group ? i.via.group : 'You');

export function filterItems(items: SharedItem[], query: string): SharedItem[] {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(i => [i.title, i.type, i.sharedBy, i.via.group || ''].some(f => f.toLowerCase().includes(q)));
}

export function sortItems(items: SharedItem[], key: SortKey): SharedItem[] {
    const t = (s: string | null) => (s ? new Date(s).getTime() : Number.POSITIVE_INFINITY);
    const out = [...items];
    const at = (i: SharedItem) => t(i.receivedAt || i.sharedAt);   // when it reached this user
    if (key === 'newest') out.sort((a, b) => at(b) - at(a));
    else if (key === 'expiring') out.sort((a, b) => t(a.expiresAt) - t(b.expiresAt) || at(b) - at(a));
    else out.sort((a, b) => a.sharedBy.localeCompare(b.sharedBy) || at(b) - at(a));
    return out;
}

export function groupItems(items: SharedItem[], by: GroupKey): { label: string; items: SharedItem[] }[] {
    if (by === 'none') return [{ label: '', items }];
    const groups = new Map<string, SharedItem[]>();
    for (const i of items) {
        const label = by === 'sharer' ? i.sharedBy : viaLabel(i) === 'You' ? 'Shared with you directly' : `Via ${i.via.group}`;
        groups.set(label, [...(groups.get(label) || []), i]);
    }
    return [...groups.entries()].map(([label, list]) => ({ label, items: list }));
}
