/**
 * Per-user browser state and the sign-in / sign-out routes (S2-92).
 * Design: documents/architecture/sign-out-and-sign-in-design-2026-11-18.md §3.2–3.3.
 *
 * Every sessionStorage key that holds one user's data is listed in config/auth-session.json, so a
 * new key is added there (data), and clearUserClientState() removes it on every way a session ends.
 */
import authSession from '../config/auth-session.json' with { type: 'json' };

export const AUTH_ROUTES = Object.freeze({ ...authSession.routes });
/** How long to wait for Clerk to activate the remaining account before falling back to the sign-in page. */
export const SET_ACTIVE_TIMEOUT_MS: number = authSession.signOut.setActiveTimeoutMs;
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
const activeAtMs = (s: SessionRef) => {
    const t = s.lastActiveAt ? new Date(s.lastActiveAt).getTime() : 0;
    if (Number.isFinite(t)) return t;
    console.error('[sign-out] invalid lastActiveAt on a remaining session; treated as oldest');
    return 0;
};
export interface SignOutTarget { redirectUrl: string; activateSessionId: string | null }
/**
 * Where to land after signing out ONE account. `others` = every signed-in session except the current one
 * (pending included, as in Clerk's own rule). An active one is activated and we go to the dashboard; if the only
 * others are pending, go to the sign-in page (Clerk's chooser) without claiming a full sign-out; none: signed-out note.
 */
export function signOutTargetFor(others: readonly SessionRef[]): SignOutTarget {
    const active = others.filter(s => s.status === SESSION_STATUS_ACTIVE)
        .reduce<SessionRef | undefined>((best, s) => (!best || activeAtMs(s) > activeAtMs(best) ? s : best), undefined);   // most recently active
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

/**
 * Clerk's signOut(callback, options) form: the callback REPLACES Clerk's own navigation (clerk-js executeSignOut),
 * so our code owns the single hard navigation. Verified in @clerk/shared SignOut type (@clerk/nextjs 6.38).
 */
export type ClerkSignOut = (callback: () => void | Promise<unknown>, options?: { sessionId?: string }) => Promise<unknown>;
export interface SignOutDeps {
    sessionId: string;
    /** Every signed-in session except the current one (pending included). */
    otherSessions: readonly SessionRef[];
    signOut: ClerkSignOut;
    setActive: (opts: { session: string }) => Promise<unknown>;
    /** Hard navigation that leaves no signed-in page in history (window.location.replace); resets the module flag and in-memory chat/graph. */
    navigate: (url: string) => void;
    clear?: () => void;
    /** No client error-reporting service exists in the app yet; console.error is the sink (no raw session id). */
    log?: (msg: string, detail: unknown) => void;
    setActiveTimeoutMs?: number;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Final contract. Everything after the session is removed runs INSIDE Clerk's signOut callback (which replaces Clerk's own
 * navigation), so the page unloads before Clerk's onAfterSetActive / router.refresh can soft-redirect:
 *   signOut -> [callback: setActive (best effort, bounded by a timeout, logged on failure) -> clear -> hard navigate].
 * If signOut rejects: nothing is cleared, the flag is reset and the error is rethrown (the caller resets pending, shows an error).
 * On success the flag stays set; the navigation resets the module (bfcache: see bfcacheRecovery).
 */
export async function signOutThisAccount({ sessionId, otherSessions, signOut, setActive, navigate, clear = clearUserClientState, log = console.error, setActiveTimeoutMs = SET_ACTIVE_TIMEOUT_MS }: SignOutDeps): Promise<void> {
    const { redirectUrl, activateSessionId } = signOutTargetFor(otherSessions);
    markExpectedSignOut();
    const finish = async () => {
        let target = redirectUrl;
        if (activateSessionId) {
            try { await withTimeout(setActive({ session: activateSessionId }), setActiveTimeoutMs); } catch (e) {
                log('[sign-out] activating the remaining account failed; going to the sign-in page', e);
                target = AUTH_ROUTES.signIn;   // chooser; the sign-out itself succeeded
            }
        }
        clear();
        navigate(target);
    };
    try {
        await signOut(finish, { sessionId });
    } catch (e) {
        resetExpectedSignOut();
        throw e;
    }
}

/** Sign out every account in this browser (owner/org admin item). Same contract: clear + navigate inside the callback. */
export async function signOutAllAccounts(signOut: ClerkSignOut, navigate: (url: string) => void, clear: () => void = clearUserClientState): Promise<void> {
    markExpectedSignOut();
    try {
        await signOut(() => { clear(); navigate(AFTER_SIGN_OUT_URL); });
    } catch (e) {
        resetExpectedSignOut();
        throw e;
    }
}

/** Page restored from the back/forward cache after a sign-out: module state survived, so reset it and reload if a sign-out had happened. */
export function bfcacheRecovery(persisted: boolean): 'reload' | 'none' {
    if (!persisted) return 'none';
    const wasSigningOut = isExpectedSignOut();
    resetExpectedSignOut();
    return wasSigningOut ? 'reload' : 'none';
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
