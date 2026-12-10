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

/** Limits for a custom expiry (owner 2026-12-10: free-form durations such as "2 days", "1 hr", "30 mins"). */
export const CUSTOM_EXPIRY_MIN_MINUTES = 5;
export const CUSTOM_EXPIRY_MAX_DAYS = 365;

const UNIT_MINUTES: Record<string, number> = {
    m: 1, min: 1, mins: 1, minute: 1, minutes: 1,
    h: 60, hr: 60, hrs: 60, hour: 60, hours: 60,
    d: 1440, day: 1440, days: 1440,
    w: 10080, wk: 10080, wks: 10080, week: 10080, weeks: 10080,
};

/**
 * Parse a free-form duration into minutes: "2 days", "3d", "1hr", "30 mins", "1 week 2 days", "1.5 hours".
 * Returns { minutes } or { error } (unknown unit, empty, below CUSTOM_EXPIRY_MIN_MINUTES or above CUSTOM_EXPIRY_MAX_DAYS).
 */
export function parseDuration(text: string): { minutes: number } | { error: string } {
    const s = (text || '').trim().toLowerCase();
    if (!s) return { error: 'Enter a duration, e.g. "2 days", "1 hr" or "30 mins".' };
    const re = /(\d+(?:\.\d+)?)\s*([a-z]+)/g;
    let total = 0, consumed = '', m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
        const unit = UNIT_MINUTES[m[2]];
        if (unit === undefined) return { error: `Unknown unit "${m[2]}". Use minutes, hours, days or weeks.` };
        total += parseFloat(m[1]) * unit;
        consumed += m[0];
    }
    if (consumed.replace(/\s+/g, '') !== s.replace(/\s+|,|and/g, '')) return { error: 'Could not read that duration, e.g. "2 days" or "1 hr 30 mins".' };
    const minutes = Math.round(total);
    if (minutes < CUSTOM_EXPIRY_MIN_MINUTES) return { error: `At least ${CUSTOM_EXPIRY_MIN_MINUTES} minutes.` };
    if (minutes > CUSTOM_EXPIRY_MAX_DAYS * 1440) return { error: `At most ${CUSTOM_EXPIRY_MAX_DAYS} days.` };
    return { minutes };
}

/** ISO date `minutes` from now. */
export function expiryFromMinutes(minutes: number, now: number = Date.now()): string {
    return new Date(now + minutes * 60000).toISOString();
}
