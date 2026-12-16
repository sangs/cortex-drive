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
// Code-side minimum; the config's own requiredRoutes / requiredStorageKeys lists add to it.
const MINIMUM_ROUTES = ['signIn', 'signUp', 'afterSignIn', 'afterSignUp', 'signedOutParam'] as const;
const LOCAL_PATH_RE = /^\/(?!\/)/;
function requireList(name: string, value: unknown): string[] {
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw new Error(`auth-session.json ${name} must be an array of strings`);
    return value as string[];
}
function requireNonEmptyStrings(label: string, record: Record<string, unknown>, names: readonly string[]): void {
    for (const [key, value] of Object.entries(record)) {
        if (typeof value !== 'string' || !value) throw new Error(`auth-session.json ${label}.${key} must be a non-empty string`);
        if (label === 'routes' && key !== 'signedOutParam' && !LOCAL_PATH_RE.test(value)) {
            throw new Error(`auth-session.json routes.${key} must be a local path starting with a single "/" (got ${JSON.stringify(value)})`);   // no open redirect
        }
    }
    for (const name of names) {
        if (!(name in record)) throw new Error(`auth-session.json ${label}.${name} is required but missing`);
    }
}
requireNonEmptyStrings('routes', AUTH_ROUTES, [...MINIMUM_ROUTES, ...requireList('requiredRoutes', authSession.requiredRoutes)]);
requireNonEmptyStrings('userSessionStorageKeys', STORAGE_KEYS, requireList('requiredStorageKeys', authSession.requiredStorageKeys));
if (typeof authSession.useAccountChooser !== 'boolean') throw new Error('auth-session.json useAccountChooser must be true or false');
if (!Array.isArray(PUBLIC_ROUTES) || !PUBLIC_ROUTES.length || PUBLIC_ROUTES.some(r => typeof r !== 'string' || !r.startsWith('/'))) {
    throw new Error('auth-session.json publicRoutes must be a non-empty array of paths starting with "/"');
}
/** Config switch: use Clerk's account chooser after a one-account sign-out (flip without code change). */
export const USE_ACCOUNT_CHOOSER: boolean = authSession.useAccountChooser;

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
 * included): Clerk's account chooser (a route of the <SignIn> catch-all) lists the remaining accounts to pick from.
 * None: sign-in with the "You have signed out" note.
 */
export function signOutRedirectFor(otherSessionCount: number, useChooser: boolean = USE_ACCOUNT_CHOOSER): string {
    if (otherSessionCount <= 0) return AFTER_SIGN_OUT_URL;
    return useChooser ? AUTH_ROUTES.chooseAccount : AUTH_ROUTES.chooseAccountFallback;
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
/** Thrown after the session was removed but we could not leave the page; the caller must not say "still signed in". */
export class SignOutNavigationError extends Error {}

export interface SignOutDeps {
    sessionId: string;
    /** Count of every signed-in session except the current one (pending included). */
    otherSessionCount: number;
    signOut: ClerkSignOut;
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

async function endSessions(f: Finisher, call: (finish: () => void) => Promise<unknown>, log: (m: string, d: unknown) => void): Promise<void> {
    markExpectedSignOut();
    try {
        await call(f.run);
    } catch (e) {
        if (!f.ran()) { resetExpectedSignOut(); throw e; }   // nothing removed: honest "still signed in" error
        log('[sign-out] signOut rejected after the session was removed', describeError(e));   // removed: carry on, do not report failure
    }
    f.run();   // no-op when Clerk already ran the callback
    const err = f.error();
    if (err) { resetExpectedSignOut(); throw err; }
}

const replaceViaHref = (url: string) => { window.history.replaceState(null, '', url); window.location.href = url; };
const reloadPage = () => window.location.reload();

/**
 * Final contract (owner choice 2026-12-16, simple design): end ONLY this session; Clerk does not navigate (callback
 * form). signOut -> [callback: clear -> hard navigate]. If signOut resolves without calling the callback, the finish
 * step runs here. If signOut rejects before removal: nothing is cleared, the flag is reset and the error is rethrown.
 */
export async function signOutThisAccount({ sessionId, otherSessionCount, signOut, navigate, navigateFallback = replaceViaHref, reload = reloadPage, clear = clearUserClientState, log = console.error }: SignOutDeps): Promise<void> {
    const f = finisher(signOutRedirectFor(otherSessionCount), navigate, navigateFallback, reload, clear, log);
    await endSessions(f, finish => signOut(finish, { sessionId }), log);
}

export interface SignOutAllDeps {
    signOut: ClerkSignOut;
    navigate: (url: string) => void;
    navigateFallback?: (url: string) => void;
    reload?: () => void;
    clear?: () => void;
    log?: (msg: string, detail: unknown) => void;
}
/** Sign out every account in this browser (owner/org admin item). Same contract, no sessionId. */
export async function signOutAllAccounts({ signOut, navigate, navigateFallback = replaceViaHref, reload = reloadPage, clear = clearUserClientState, log = console.error }: SignOutAllDeps): Promise<void> {
    const f = finisher(AFTER_SIGN_OUT_URL, navigate, navigateFallback, reload, clear, log);
    await endSessions(f, finish => signOut(finish), log);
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
