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
export const PUBLIC_ROUTES: readonly string[] = Object.freeze([...authSession.publicRoutes]);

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

/** Clerk session status of a usable session; named so no string literal is repeated. */
export const SESSION_STATUS_ACTIVE = 'active';

export interface SessionRef { id: string; status: string; lastActiveAt?: Date | number | null }
const activeAtMs = (s: SessionRef) => (s.lastActiveAt ? new Date(s.lastActiveAt).getTime() : 0);
export interface SignOutTarget { redirectUrl: string; activateSessionId: string | null }
/**
 * Where to land after signing out ONE account. `others` = every signed-in session except the current one
 * (pending included, as in Clerk's own rule). An active one is activated and we go to the dashboard; if the only
 * others are pending, go to the sign-in page (Clerk's chooser) without claiming a full sign-out; none: signed-out note.
 */
export function signOutTargetFor(others: readonly SessionRef[]): SignOutTarget {
    const active = others.filter(s => s.status === SESSION_STATUS_ACTIVE).sort((a, b) => activeAtMs(b) - activeAtMs(a))[0];   // most recently active
    if (active) return { redirectUrl: AUTH_ROUTES.afterSignIn, activateSessionId: active.id };
    if (others.length > 0) return { redirectUrl: AUTH_ROUTES.signIn, activateSessionId: null };
    return { redirectUrl: AFTER_SIGN_OUT_URL, activateSessionId: null };
}

export type GuardAction = 'none' | 'clear' | 'clear-and-redirect' | 'clear-and-reload';
/** SessionGuard still clears on every transition but, during an expected sign-out, the navigation to redirectUrl is the only destination (R11 B1). */
export function guardAction(transition: SessionTransition, expectedSignOut: boolean): GuardAction {
    if (expectedSignOut && (transition === 'clear-and-redirect' || transition === 'clear-and-reload')) return 'clear';
    return transition;
}

// Module-level (not storage): any page load resets it.
let expectedSignOut = false;
export function markExpectedSignOut(): void { expectedSignOut = true; }
export function resetExpectedSignOut(): void { expectedSignOut = false; }
export function isExpectedSignOut(): boolean { return expectedSignOut; }

export interface SignOutDeps {
    sessionId: string;
    /** Every signed-in session except the current one (pending included). */
    otherSessions: readonly SessionRef[];
    signOut: (opts: { sessionId: string; redirectUrl: string }) => Promise<unknown>;
    setActive: (opts: { session: string }) => Promise<unknown>;
    /** Hard navigation (window.location.assign): resets the module flag and all in-memory chat/graph. */
    navigate: (url: string) => void;
    clear?: () => void;
}
/**
 * Sign out this account only, then ALWAYS hard-navigate. Order: signOut, activate a remaining session (if any),
 * clear client state, navigate. A failure at any step before that leaves state intact and rethrows.
 * The expected-sign-out flag is reset in finally, so it never outlives the operation.
 */
export async function signOutThisAccount({ sessionId, otherSessions, signOut, setActive, navigate, clear = clearUserClientState }: SignOutDeps): Promise<void> {
    const { redirectUrl, activateSessionId } = signOutTargetFor(otherSessions);
    markExpectedSignOut();
    try {
        if (otherSessions.length === 0) clear();   // idempotent; the navigation may unload the page first
        await signOut({ sessionId, redirectUrl });
    } catch (e) {
        resetExpectedSignOut();   // signOut failed: still signed in, later real transitions must be handled
        throw e;
    }
    // signOut resolved: the account is gone. Always clear and hard-navigate (the navigation resets the flag).
    let target = redirectUrl;
    if (activateSessionId) {
        try { await setActive({ session: activateSessionId }); } catch { target = AUTH_ROUTES.signIn; }   // chooser, never "sign out failed"
    }
    clear();
    navigate(target);
}

/** Sign out every account in this browser (owner/org admin item). */
export async function signOutAllAccounts(
    signOut: (opts: { redirectUrl: string }) => Promise<unknown>,
    navigate: (url: string) => void,
    clear: () => void = clearUserClientState,
): Promise<void> {
    markExpectedSignOut();
    try {
        clear();
        await signOut({ redirectUrl: AFTER_SIGN_OUT_URL });
    } catch (e) {
        resetExpectedSignOut();
        throw e;
    }
    clear();
    navigate(AFTER_SIGN_OUT_URL);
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
