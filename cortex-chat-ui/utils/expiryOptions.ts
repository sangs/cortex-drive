/**
 * Expiry presets for shares and links: one list for every dialog and for changing an expiry later (D-40,
 * security/share-records-authorization-and-expiry-design-2026-12-09.md §3.3). days 0 = no expiry.
 */
export type ExpiryOption = { label: string; days: number };

/** Person, group and graph-link shares. */
export const SHARE_EXPIRY_OPTIONS: ExpiryOption[] = [
    { label: 'No expiry', days: 0 },
    { label: '24 hours', days: 1 },
    { label: '7 days', days: 7 },
    { label: '30 days', days: 30 },
];

/** Legacy node links in ShareModal (always expire). */
export const NODE_LINK_EXPIRY_OPTIONS: ExpiryOption[] = [
    { label: '1 day', days: 1 },
    { label: '7 days', days: 7 },
    { label: '30 days', days: 30 },
    { label: '90 days', days: 90 },
];

/** ISO date `days` from now, or null for no expiry. */
export function expiryFromDays(days: number, now: number = Date.now()): string | null {
    return days > 0 ? new Date(now + days * 86400000).toISOString() : null;
}
