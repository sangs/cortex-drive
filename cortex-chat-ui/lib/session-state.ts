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

// Fail loudly at load if the config is malformed (a silent default would send users to a wrong page).
for (const [name, value] of Object.entries(AUTH_ROUTES)) {
    if (typeof value !== 'string' || !value) throw new Error(`auth-session.json routes.${name} must be a non-empty string`);
}
for (const route of ['signIn', 'afterSignIn', 'signedOutParam'] as const) {
    if (!AUTH_ROUTES[route]) throw new Error(`auth-session.json routes.${route} is required`);
}
if (!PUBLIC_ROUTES.length || PUBLIC_ROUTES.some(r => typeof r !== 'string' || !r.startsWith('/'))) {
    throw new Error('auth-session.json publicRoutes must be a non-empty list of paths starting with "/"');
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

/**
 * Where to land after signing out ONE account. Other signed-in sessions (every one except the current, pending
 * included): plain sign-in page, where Clerk lists the remaining accounts to pick from. None: sign-in with the
 * "You have signed out" note.
 */
export function signOutRedirectFor(otherSessionCount: number): string {
    return otherSessionCount > 0 ? AUTH_ROUTES.signIn : AFTER_SIGN_OUT_URL;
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
    /** Count of every signed-in session except the current one (pending included). */
    otherSessionCount: number;
    signOut: ClerkSignOut;
    /** Hard navigation that leaves no signed-in page in history (window.location.replace); resets the module flag and in-memory chat/graph. */
    navigate: (url: string) => void;
    clear?: () => void;
    /** No client error-reporting service exists in the app yet; console.error is the sink. */
    log?: (msg: string, detail: unknown) => void;
}

/**
 * Runs after the session is removed: clear client state, then hard navigate. Never throws (a failure here must not be
 * reported as "sign out failed" once the session is gone); a clear failure is logged and the navigation still happens.
 */
function finishFor(url: string, navigate: (u: string) => void, clear: () => void, log: (m: string, d: unknown) => void): () => void {
    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        try { clear(); } catch (e) { log('[sign-out] clearing client state failed', e); }
        try { navigate(url); } catch (e) { log('[sign-out] navigation failed', e); }
    };
    return finish;
}

/**
 * Final contract (owner choice 2026-12-16, simple design): end ONLY this session; Clerk does not navigate (callback
 * form). signOut -> [callback: clear -> hard navigate]. If signOut resolves without calling the callback, the finish
 * step runs here. If signOut rejects: nothing is cleared, the flag is reset and the error is rethrown.
 */
export async function signOutThisAccount({ sessionId, otherSessionCount, signOut, navigate, clear = clearUserClientState, log = console.error }: SignOutDeps): Promise<void> {
    const finish = finishFor(signOutRedirectFor(otherSessionCount), navigate, clear, log);
    markExpectedSignOut();
    try {
        await signOut(finish, { sessionId });
    } catch (e) {
        resetExpectedSignOut();
        throw e;
    }
    finish();   // no-op when Clerk already ran the callback
}

/** Sign out every account in this browser (owner/org admin item). Same contract, no sessionId. */
export async function signOutAllAccounts(signOut: ClerkSignOut, navigate: (url: string) => void, clear: () => void = clearUserClientState, log: (m: string, d: unknown) => void = console.error): Promise<void> {
    const finish = finishFor(AFTER_SIGN_OUT_URL, navigate, clear, log);
    markExpectedSignOut();
    try {
        await signOut(finish);
    } catch (e) {
        resetExpectedSignOut();
        throw e;
    }
    finish();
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
