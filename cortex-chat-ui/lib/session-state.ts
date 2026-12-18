/**
 * Per-user browser state and the sign-in / sign-out routes (S2-92).
 * Design: documents/architecture/sign-out-and-sign-in-design-2026-11-18.md §3.2–3.3.
 *
 * Every sessionStorage key that holds one user's data is listed in config/auth-session.json, so a
 * new key is added there (data), and clearUserClientState() removes it on every way a session ends.
 */
import authSession from '../config/auth-session.json' with { type: 'json' };

export const AUTH_ROUTES = Object.freeze({ ...authSession.routes });
/** Named keys, so code reads STORAGE_KEYS.dashboard rather than repeating the string. */
export const STORAGE_KEYS = Object.freeze({ ...authSession.userSessionStorageKeys });
export const USER_SESSION_STORAGE_KEYS: readonly string[] = Object.freeze(Object.values(STORAGE_KEYS));

/** Routes open without a session (Clerk route patterns); proxy.ts protects every other route. */
export const PUBLIC_ROUTES: readonly string[] = Object.freeze([...requireList('publicRoutes', authSession.publicRoutes)]);

// Fail loudly at load if the config is malformed (a silent default would send users to a wrong page).
// The required route and storage-key names are data: requiredRoutes / requiredStorageKeys in the config (one list).
// A local path starts with ONE "/" and not "/\" either (browsers treat a backslash as a slash).
const LOCAL_PATH_RE = /^\/(?![\/\\])/;
export const isLocalPath = (value: string): boolean => LOCAL_PATH_RE.test(value);
function requireList(name: string, value: unknown): string[] {
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw new Error(`auth-session.json ${name} must be an array of strings`);
    return value as string[];
}
function requireNonEmptyStrings(label: string, record: Record<string, unknown>, names: readonly string[]): void {
    for (const [key, value] of Object.entries(record)) {
        if (typeof value !== 'string' || !value) throw new Error(`auth-session.json ${label}.${key} must be a non-empty string`);
        if (label === 'routes' && key !== 'signedOutParam' && !isLocalPath(value)) {
            throw new Error(`auth-session.json routes.${key} must be a local path starting with a single "/" (got ${JSON.stringify(value)})`);   // no open redirect
        }
    }
    for (const name of names) {
        if (!(name in record)) throw new Error(`auth-session.json ${label}.${name} is required but missing`);
    }
}
requireNonEmptyStrings('routes', AUTH_ROUTES, requireList('requiredRoutes', authSession.requiredRoutes));
requireNonEmptyStrings('userSessionStorageKeys', STORAGE_KEYS, requireList('requiredStorageKeys', authSession.requiredStorageKeys));
if (!PUBLIC_ROUTES.length || PUBLIC_ROUTES.some(r => typeof r !== 'string' || !r.startsWith('/'))) {
    throw new Error('auth-session.json publicRoutes must be a non-empty array of paths starting with "/"');
}
/** Milliseconds after the sign-out navigation before the page counts as stuck (config, validated). */
export const SIGN_OUT_STUCK_MS: number = authSession.signOutStuckMs;
if (typeof SIGN_OUT_STUCK_MS !== 'number' || !Number.isFinite(SIGN_OUT_STUCK_MS) || SIGN_OUT_STUCK_MS <= 0) {
    throw new Error('auth-session.json signOutStuckMs must be a positive number');
}
/** Where Clerk sends a user after sign-out: the sign-in page, with the "You have signed out" note. */
export const AFTER_SIGN_OUT_URL = `${AUTH_ROUTES.signIn}?${AUTH_ROUTES.signedOutParam}=1`;

const PUBLIC_ROUTE_RES = PUBLIC_ROUTES.map(p => new RegExp(`^${p}$`));
/** True when `pathname` is reachable without a session (same patterns as proxy.ts). */
export function isPublicPath(pathname: string): boolean {
    return PUBLIC_ROUTE_RES.some(re => re.test(pathname));
}

/**
 * What SessionGuard does when Clerk's signed-in user changes. Pure, so it is unit-tested.
 * - signed out (anyone → nobody): clear; leave a protected page for the sign-in page
 * - a different user (A → B) on the same tab: clear, then reload so no in-memory state survives
 * - nobody signed in on load: clear (per-user state has no owner)
 */
/**
 * The owner of per-user browser state is the user AND the organization they are working in (retro review A5-L4):
 * switching organization with the same user must not leave the previous organization's chat or graph on screen.
 * SessionGuard, sessionTransition and the dashboard's saved state all use this one key.
 */
export function sessionOwnerKey(userId: string | null | undefined, orgId?: string | null): string | null {
    return userId ? `${userId}:${orgId ?? ''}` : null;
}

/**
 * May the dashboard write its in-memory chat/graph to sessionStorage now? Only while the state still belongs to the
 * current owner (user + organization). On an organization switch the old organization's messages are still in memory
 * for one render; persisting them under the new owner's key would make the reload after SessionGuard's clear restore them.
 */
export function shouldPersistDashboard(stateOwner: string | null, currentOwner: string | null): boolean {
    return stateOwner !== null && currentOwner !== null && stateOwner === currentOwner;
}

export type SessionTransition = 'none' | 'clear' | 'clear-and-redirect' | 'clear-and-reload';
export function sessionTransition(prevUserId: string | null, userId: string | null, pathname: string): SessionTransition {
    if (!userId) return prevUserId && !isPublicPath(pathname) ? 'clear-and-redirect' : 'clear';
    if (prevUserId && prevUserId !== userId) return 'clear-and-reload';
    return 'none';
}

export type GuardAction = 'none' | 'clear' | 'clear-and-redirect' | 'clear-and-reload';
/**
 * During an expected sign-out (always user -> nobody) the navigation to the sign-in page is the only destination, so
 * only the redirect is downgraded. A user/organization change (A:org1 -> A:org2, or A -> B) is never a sign-out and
 * must still reload so no previous owner's data stays on screen.
 */
export function guardAction(transition: SessionTransition, expectedSignOut: boolean): GuardAction {
    if (expectedSignOut && transition === 'clear-and-redirect') return 'clear';
    return transition;
}

// Module-level (not storage): any page load resets it.
let expectedSignOut = false;
export function markExpectedSignOut(): void { expectedSignOut = true; }
export function resetExpectedSignOut(): void { expectedSignOut = false; }
export function isExpectedSignOut(): boolean { return expectedSignOut; }

/**
 * Clerk's signOut(callback, options) form: the callback REPLACES Clerk's own navigation (clerk-js executeSignOut),
 * so our code owns the single hard navigation. Verified in @clerk/shared SignOut type (@clerk/nextjs 6.38).
 */
export type ClerkSignOut = (callback: () => void | Promise<unknown>) => Promise<unknown>;
/** Thrown after the session was removed but we could not leave the page; the caller must not say "still signed in". */
export class SignOutNavigationError extends Error {}

export interface SignOutDeps {
    signOut: ClerkSignOut;
    /** Fresh check with Clerk that a session still exists (getToken({ skipCache: true }) non-null). Throws are treated as "still signed in". */
    hasSession: () => Promise<boolean>;
    /** Hard navigation that leaves no signed-in page in history (window.location.replace); resets the module flag and in-memory chat/graph. */
    navigate: (url: string) => void;
    /** If navigate throws: href with history.replaceState (replace semantics). */
    navigateFallback?: (url: string) => void;
    /** If both navigations fail: reload, so proxy.ts redirects a signed-out user to sign-in. */
    reload?: () => void;
    clear?: () => void;
    /** No client error-reporting service exists in the app yet; console.error is the sink. */
    log?: (msg: string, detail: unknown) => void;
}

/** Log only the message/code of an error, never the object (it can carry session or URL detail). */
function describeError(e: unknown): string {
    const x = e as { code?: unknown; message?: unknown } | null;
    return `${typeof x?.code === 'string' ? `${x.code}: ` : ''}${typeof x?.message === 'string' ? x.message : 'unknown error'}`;
}

interface Finisher { run: () => void; ran: () => boolean; error: () => SignOutNavigationError | null }
/**
 * Runs after the session is removed: clear client state, then hard navigate (never throws). A clear failure is logged
 * and navigation still happens. If navigate throws, try the fallback to the sign-in-with-note URL; if that fails too,
 * reload (proxy.ts sends a signed-out user to sign-in) and keep the error for the caller, which resets the flag.
 */
function finisher(url: string, navigate: (u: string) => void, navigateFallback: (u: string) => void, reload: () => void, clear: () => void, log: (m: string, d: unknown) => void): Finisher {
    let finished = false;
    let error: SignOutNavigationError | null = null;
    const run = () => {
        if (finished) return;
        finished = true;
        try { clear(); } catch (e) { log('[sign-out] clearing client state failed', describeError(e)); }
        try { navigate(url); return; } catch (e) { log('[sign-out] navigation failed; trying the fallback', describeError(e)); }
        try { navigateFallback(AFTER_SIGN_OUT_URL); } catch (e) {
            log('[sign-out] fallback navigation failed; reloading', describeError(e));
            try { reload(); } catch (e2) { log('[sign-out] reload failed', describeError(e2)); }
            error = new SignOutNavigationError('Signed out, but the page could not leave. Reload to continue.');
        }
    };
    return { run, ran: () => finished, error: () => error };
}

const replaceViaHref = (url: string) => { window.history.replaceState(null, '', url); window.location.href = url; };
const reloadPage = () => window.location.reload();

/**
 * Sign out (owner decision 2026-12-16, option A: one account per browser profile, Clerk multi-session stays off).
 * Clerk does not navigate (callback form). signOut -> [callback: clear -> hard navigate to the sign-in page]. If signOut
 * resolves without calling the callback, the finish step runs here. If signOut rejects before removal: nothing is
 * cleared, the flag is reset and the error is rethrown; if Clerk reports no session after the rejection, the finish step runs.
 * A rejection after removal is logged, not reported.
 */
export async function signOutSession({ signOut, hasSession, navigate, navigateFallback = replaceViaHref, reload = reloadPage, clear = clearUserClientState, log = console.error }: SignOutDeps): Promise<void> {
    const f = finisher(AFTER_SIGN_OUT_URL, navigate, navigateFallback, reload, clear, log);
    markExpectedSignOut();
    try {
        await signOut(f.run);
    } catch (e) {
        if (!f.ran()) {
            // Clerk can reject after the server already ended the session: ask Clerk before claiming "still signed in".
            const stillSignedIn = await hasSession().catch(() => true);
            if (stillSignedIn) { resetExpectedSignOut(); throw e; }   // honest "still signed in" error
            log('[sign-out] signOut rejected but the session is gone; finishing', describeError(e));
        } else log('[sign-out] signOut rejected after the session was removed', describeError(e));   // removed: carry on, do not report failure
    }
    f.run();   // no-op when Clerk already ran the callback
    const err = f.error();
    if (err) { resetExpectedSignOut(); throw err; }
}

/**
 * Arms the "page did not leave" timer after the sign-out navigation. If the page is still alive after
 * SIGN_OUT_STUCK_MS, onStuck runs (reset the flag, re-enable the button, show the error). Returns a cancel function.
 */
export function armStuckTimer(onStuck: () => void, ms: number = SIGN_OUT_STUCK_MS, schedule: (fn: () => void, ms: number) => unknown = setTimeout, cancel: (h: unknown) => void = h => clearTimeout(h as ReturnType<typeof setTimeout>)): () => void {
    const handle = schedule(() => { resetExpectedSignOut(); onStuck(); }, ms);
    return () => cancel(handle);
}

export interface BfcacheInput {
    persisted: boolean;
    /** Owner key the page was rendered under (null on public pages). */
    pageOwner: string | null;
    /** Owner key from a FRESH Clerk check at restore time (null: signed out / unverifiable). */
    currentOwner: string | null;
}
/**
 * A page restored from the back/forward cache is frozen: module state and in-memory chat/graph survive a sign-out.
 * On EVERY persisted restore: reset the sign-out flag, and reload when a sign-out was in progress, or the page had an
 * owner and the current owner is different or missing. Public pages (no owner) are left alone.
 */
export function bfcacheRecovery({ persisted, pageOwner, currentOwner }: BfcacheInput): 'reload' | 'none' {
    if (!persisted) return 'none';
    const wasSigningOut = isExpectedSignOut();
    resetExpectedSignOut();
    if (wasSigningOut) return 'reload';
    return pageOwner !== null && pageOwner !== currentOwner ? 'reload' : 'none';
}

/**
 * Owner key from a FRESH session token's claims (sub = user, org_id or o.id = organization). The frozen page's own
 * userId/orgId are stale after a bfcache restore (another user may have signed in in another tab), so the restore
 * check must read the owner from the token Clerk just issued. Unreadable token -> null (fail closed: the page reloads).
 */
export function ownerKeyFromToken(token: string | null | undefined): string | null {
    if (!token) return null;
    try {
        const part = token.split('.')[1];
        if (!part) return null;
        const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
        const claims = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='))) as { sub?: unknown; org_id?: unknown; o?: { id?: unknown } };
        const org = typeof claims.org_id === 'string' ? claims.org_id : typeof claims.o?.id === 'string' ? claims.o.id : null;
        return sessionOwnerKey(typeof claims.sub === 'string' ? claims.sub : null, org);
    } catch { return null; }
}

type Clearer = () => void;
const extraClearers = new Set<Clearer>();

/** In-memory caches keyed by user (e.g. the capabilities cache) register here to be cleared too. */
export function registerUserStateClearer(fn: Clearer): void {
    extraClearers.add(fn);
}

/** Removes every registered per-user key and in-memory cache. Safe to call more than once. */
export function clearUserClientState(storage: Pick<Storage, 'removeItem'> | null = safeSessionStorage()): void {
    if (storage) {
        for (const key of USER_SESSION_STORAGE_KEYS) {
            try { storage.removeItem(key); } catch { /* non-fatal */ }
        }
    }
    for (const fn of extraClearers) {
        try { fn(); } catch { /* non-fatal */ }
    }
}

/**
 * Saved dashboard state belongs to one user. Returns the state only when it was written by
 * `userId`; anything else (another user's state, or state from before S2-92 with no owner) is
 * not restored.
 */
export function ownedDashboardState<T extends { ownerUserId?: string }>(saved: T | null, userId: string | null | undefined): T | null {
    if (!saved || !userId) return null;
    return saved.ownerUserId === userId ? saved : null;
}

function safeSessionStorage(): Storage | null {
    try { return typeof sessionStorage === 'undefined' ? null : sessionStorage; } catch { return null; }
}
