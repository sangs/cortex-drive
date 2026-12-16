/**
 * S2-92 (2026-11-19): sign out and sign back in. Design:
 * documents/architecture/sign-out-and-sign-in-design-2026-11-18.md. Run: `npm test`.
 *
 * Behaviour checks on lib/session-state.ts (pure), plus source checks that every signed-in page
 * has the account menu, routes come from config, and the dashboard never restores another user's
 * chat and graph.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
    AFTER_SIGN_OUT_URL, AUTH_ROUTES, PUBLIC_ROUTES, STORAGE_KEYS, USER_SESSION_STORAGE_KEYS,
    clearUserClientState, guardAction, isExpectedSignOut, isPublicPath, markExpectedSignOut, resetExpectedSignOut, signOutAllAccounts, signOutTargetFor, SESSION_STATUS_ACTIVE, signOutThisAccount, ownedDashboardState, registerUserStateClearer, sessionOwnerKey, sessionTransition, shouldPersistDashboard,
} from '../lib/session-state.ts';

let passed = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); passed++; };
const eq = (a: unknown, b: unknown, msg: string) => { assert.deepEqual(a, b, msg); passed++; };
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// ── Registry and routes ──────────────────────────────────────────────────────────────────────
ok(USER_SESSION_STORAGE_KEYS.includes('cortex_dashboard'), 'dashboard chat + graph key is registered');
ok(USER_SESSION_STORAGE_KEYS.includes('pending_activated'), 'pending-activation flag is registered');
eq(AFTER_SIGN_OUT_URL, '/sign-in?signed_out=1', 'after sign-out: the sign-in page with the note (owner decision)');
ok(PUBLIC_ROUTES.length > 0, 'public routes come from config');

// ── Clearing ─────────────────────────────────────────────────────────────────────────────────
const store = new Map<string, string>([['cortex_dashboard', '{}'], ['pending_activated', '1'], ['unrelated', 'x']]);
let extraCleared = 0;
registerUserStateClearer(() => { extraCleared++; });
registerUserStateClearer(() => { throw new Error('one failing clearer must not stop the rest'); });
clearUserClientState({ removeItem: (k: string) => { store.delete(k); } });
ok(!store.has('cortex_dashboard') && !store.has('pending_activated'), 'every registered key is removed');
ok(store.has('unrelated'), 'keys outside the registry are left alone');
eq(extraCleared, 1, 'registered in-memory caches are cleared too');
clearUserClientState(null);   // no storage (server render, blocked storage) is not an error
ok(true, 'clearing with no storage does not throw');

// ── Saved dashboard state belongs to one user ────────────────────────────────────────────────
const saved = { ownerUserId: 'user_A', messages: [1] };
eq(ownedDashboardState(saved, 'user_A'), saved, 'the owner gets their state back');
eq(ownedDashboardState(saved, 'user_B'), null, 'another user on the same tab gets nothing');
eq(ownedDashboardState({ messages: [1] }, 'user_A'), null, 'state with no owner (pre-S2-92) is not restored');
eq(ownedDashboardState(saved, null), null, 'nobody signed in: nothing restored');

// ── Session transitions (every way a session ends) ───────────────────────────────────────────
eq(sessionTransition('user_A', null, '/dashboard'), 'clear-and-redirect', 'sign-out on a protected page: clear and go to sign-in');
eq(sessionTransition('user_A', null, '/graph-view/abc'), 'clear', 'sign-out on a guest link page: clear, stay');
eq(sessionTransition(null, null, '/sign-in'), 'clear', 'signed out on load: clear');
eq(sessionTransition('user_A', 'user_B', '/dashboard'), 'clear-and-reload', 'a different user on the same tab: clear and reload');
eq(sessionTransition(null, 'user_A', '/dashboard'), 'none', 'first load signed in: keep state (reload survives)');
eq(sessionTransition('user_A', 'user_A', '/dashboard'), 'none', 'same user: nothing');

// ── Organization switch for the same user (A5-L4) ────────────────────────────────────────────
eq(sessionOwnerKey(null, 'org_1'), null, 'no user: no owner key');
ok(sessionOwnerKey('user_A', 'org_1') !== sessionOwnerKey('user_A', 'org_2'), 'same user, different organization: different owner key');
eq(sessionOwnerKey('user_A', 'org_1'), sessionOwnerKey('user_A', 'org_1'), 'same user and organization: same key');
ok(sessionOwnerKey('user_A', null) !== sessionOwnerKey('user_A', 'org_1'), 'personal workspace vs an organization: different key');
eq(sessionTransition(sessionOwnerKey('user_A', 'org_1'), sessionOwnerKey('user_A', 'org_2'), '/dashboard'), 'clear-and-reload',
   'switching organization clears and reloads (previous org chat/graph not left on screen)');
eq(sessionTransition(sessionOwnerKey('user_A', 'org_1'), sessionOwnerKey('user_A', 'org_1'), '/dashboard'), 'none', 'same org: nothing');
const orgSaved = { ownerUserId: sessionOwnerKey('user_A', 'org_1')!, messages: [1] };
eq(ownedDashboardState(orgSaved, sessionOwnerKey('user_A', 'org_2')), null, 'saved dashboard state is not restored in another organization');
eq(ownedDashboardState(orgSaved, sessionOwnerKey('user_A', 'org_1')), orgSaved, 'saved dashboard state is restored in the same organization');
// The persist effect must not write the old organization's state under the new owner key (same commit as the clear+reload).
ok(shouldPersistDashboard(sessionOwnerKey('user_A', 'org_1'), sessionOwnerKey('user_A', 'org_1')), 'same owner: persist');
ok(!shouldPersistDashboard(sessionOwnerKey('user_A', 'org_1'), sessionOwnerKey('user_A', 'org_2')), 'org switched, old state still in memory: do NOT persist');
ok(!shouldPersistDashboard(null, sessionOwnerKey('user_A', 'org_1')) && !shouldPersistDashboard(sessionOwnerKey('user_A', 'org_1'), null), 'state not yet loaded for an owner, or nobody signed in: do not persist');
{   // simulate: storage cleared by SessionGuard, then the stale persist effect would run before the reload
    const store = new Map<string, string>();
    const stateOwner = sessionOwnerKey('user_A', 'org_1'), nowOwner = sessionOwnerKey('user_A', 'org_2');
    if (shouldPersistDashboard(stateOwner, nowOwner)) store.set('cortex_dashboard', JSON.stringify({ ownerUserId: nowOwner, messages: ['org_1 chat'] }));
    const restored = ownedDashboardState(store.has('cortex_dashboard') ? JSON.parse(store.get('cortex_dashboard')!) : null, nowOwner);
    eq(restored, null, 'after the org switch nothing of the old organization can be restored');
}
const dash0 = read('app/dashboard/page.tsx');
ok(/stateOwnerRef\.current === null && sessionOwner\) stateOwnerRef\.current = sessionOwner/.test(dash0), 'a first (null → owner) adoption does not block persisting; only old → new owner does');
ok(/stateOwnerRef\.current = sessionOwner/.test(dash0) && /shouldPersistDashboard\(stateOwnerRef\.current, sessionOwner\)/.test(dash0), 'dashboard persist effect is gated on the state owner');
ok(/orgId/.test(guard0()) && /sessionOwnerKey\(userId, orgId\)/.test(guard0()), 'SessionGuard watches the organization too');
function guard0() { return read('components/SessionGuard.tsx'); }

// ── Public paths match proxy.ts patterns ─────────────────────────────────────────────────────
ok(isPublicPath('/') && isPublicPath('/sign-in') && isPublicPath('/sign-in/factor-one'), 'landing and sign-in are public');
ok(isPublicPath('/graph-view/tok123'), 'guest graph links are public');
ok(!isPublicPath('/dashboard') && !isPublicPath('/settings/sharing') && !isPublicPath('/finops') && !isPublicPath('/admin'),
   'signed-in pages are protected');

// ── Wiring (source checks) ───────────────────────────────────────────────────────────────────
const layout = read('app/layout.tsx');
ok(/<SessionGuard \/>/.test(layout), 'SessionGuard is mounted once in the root layout');
ok(/afterSignOutUrl=\{AFTER_SIGN_OUT_URL\}/.test(layout) && /signInUrl=\{AUTH_ROUTES\.signIn\}/.test(layout),
   'ClerkProvider routes come from config');

const proxy = read('proxy.ts');
ok(/createRouteMatcher\(\[\.\.\.PUBLIC_ROUTES\]\)/.test(proxy), 'proxy.ts public routes come from config');
ok(!/"\/graph-view\(\.\*\)"/.test(proxy), 'no inline public route list in proxy.ts');

const guard = read('components/SessionGuard.tsx');
ok(/clearUserClientState\(\)/.test(guard) && /window\.location\.replace\(AFTER_SIGN_OUT_URL\)/.test(guard),
   'SessionGuard clears state and hard-navigates on sign-out');
ok(/useAuth\(\)/.test(guard) && !/onClick/.test(guard), 'SessionGuard watches the session, not a button');

const menu = read('components/AccountMenu.tsx');
ok(/signOutThisAccount\(\{ sessionId: session\.id/.test(menu) && !/signOut\(\{ redirectUrl/.test(menu), 'Sign out passes the current sessionId (this account only)');
ok(/s\.id !== session\.id/.test(menu) && !/'active'/.test(menu), 'remaining sessions are all others (pending included)');
ok(/disabled=\{!session \|\| pending\}/.test(menu) && /if \(pending\) return/.test(menu), 'pending disables buttons and ignores repeat clicks');
ok(/\{ admin \} = useCapabilities\(\)/.test(menu) && /signOutAllButton = admin && /.test(menu), 'Sign out of all accounts renders only when admin');
ok(/<UserButton/.test(menu), 'Clerk account page (active devices) stays reachable');

for (const page of ['app/dashboard/page.tsx', 'app/settings/sharing/page.tsx', 'app/settings/groups/page.tsx',
                    'app/finops/page.tsx', 'app/admin/page.tsx']) {
    ok(/<AccountMenu[\s/>]/.test(read(page)), `${page} shows the account menu`);
}

const dash = read('app/dashboard/page.tsx');
ok(!/afterSignOutUrl=/.test(dash), 'deprecated UserButton afterSignOutUrl prop removed');
ok(!/Enterprise Tier/.test(dash), 'hard-coded tier label removed');
ok(!/'cortex_dashboard'|'pending_activated'/.test(dash), 'dashboard uses STORAGE_KEYS, not string literals');
ok(/ownerUserId: sessionOwner/.test(dash) && /sessionOwnerKey\(userId, orgId\)/.test(dash), 'saved dashboard state records its owner (user + organization, A5-L4)');
ok(/ownedDashboardState\(/.test(dash), 'restore checks the owner');
eq(STORAGE_KEYS.dashboard, 'cortex_dashboard', 'dashboard key unchanged (existing tabs keep working for the same user)');

const signIn = read('app/sign-in/[[...sign-in]]/page.tsx');
ok(/AUTH_ROUTES\.signedOutParam/.test(signIn) && /You have signed out/.test(signIn), 'sign-in page shows the signed-out note');
eq(AUTH_ROUTES.afterSignIn, '/dashboard', 'after sign-in fallback is the dashboard');

// ── Per-account sign-out (design 2026-12-16 R2, R6, R11) ─────────────────────────────────────
eq(signOutTargetFor([]), { redirectUrl: AFTER_SIGN_OUT_URL, activateSessionId: null }, 'no other session: sign-in page with note');
eq(signOutTargetFor([{ id: 'p', status: 'pending' }, { id: 'a', status: SESSION_STATUS_ACTIVE }]), { redirectUrl: AUTH_ROUTES.afterSignIn, activateSessionId: 'a' }, 'active other: activate it, dashboard');
eq(signOutTargetFor([{ id: 'p', status: 'pending' }]), { redirectUrl: AUTH_ROUTES.signIn, activateSessionId: null }, 'only a pending other: sign-in chooser, no sign-out claim');
eq(sessionTransition('user_A:', 'user_B:', '/dashboard'), 'clear-and-reload', 'A to B same tab: clear-and-reload');
eq(sessionTransition('user_A:', null, '/dashboard'), 'clear-and-redirect', 'A to nobody on protected path: clear-and-redirect');
eq(guardAction('clear-and-redirect', true), 'clear', 'expected sign-out: redirect suppressed, still clears');
eq(guardAction('clear-and-reload', true), 'clear', 'expected sign-out: reload suppressed');
eq(guardAction('clear-and-reload', false), 'clear-and-reload', 'unexpected change: reload kept');
eq(guardAction('none', true), 'none', 'no transition: nothing');
ok(!isExpectedSignOut(), 'flag unset on fresh module load');
markExpectedSignOut(); ok(isExpectedSignOut(), 'flag set'); resetExpectedSignOut();
{
    const order: string[] = [];
    const sign = async (o: { sessionId: string; redirectUrl: string }) => { order.push(`signOut:${o.sessionId}:${o.redirectUrl}`); };
    const setActive = async (o: { session: string }) => { order.push(`setActive:${o.session}`); };
    const nav = (u: string) => order.push(`nav:${u}`);
    const clear = () => order.push('clear');
    await signOutThisAccount({ sessionId: 's1', otherSessions: [], signOut: sign, setActive, navigate: nav, clear });
    eq(order, ['clear', `signOut:s1:${AFTER_SIGN_OUT_URL}`, 'clear', `nav:${AFTER_SIGN_OUT_URL}`], 'last session: clear (idempotent), sign out, clear, hard navigate');
    ok(isExpectedSignOut(), 'flag stays set on success (hard navigation resets it)'); resetExpectedSignOut(); order.length = 0;
    await signOutThisAccount({ sessionId: 's1', otherSessions: [{ id: 's2', status: 'active' }], signOut: sign, setActive, navigate: nav, clear });
    eq(order, [`signOut:s1:${AUTH_ROUTES.afterSignIn}`, 'setActive:s2', 'clear', `nav:${AUTH_ROUTES.afterSignIn}`], 'others remain: sign out, activate remaining, clear, hard navigate');
    resetExpectedSignOut(); order.length = 0;
    await signOutThisAccount({ sessionId: 's1', otherSessions: [{ id: 'old', status: 'active', lastActiveAt: 1000 }, { id: 'new', status: 'active', lastActiveAt: 2000 }], signOut: sign, setActive, navigate: nav, clear });
    ok(order.includes('setActive:new') && !order.includes('setActive:old'), 'two active others: the most recently active is activated');
    resetExpectedSignOut(); order.length = 0;
    await signOutThisAccount({ sessionId: 's1', otherSessions: [{ id: 'p', status: 'pending' }], signOut: sign, setActive, navigate: nav, clear });
    eq(order, [`signOut:s1:${AUTH_ROUTES.signIn}`, 'clear', `nav:${AUTH_ROUTES.signIn}`], 'only pending others: no setActive, navigate to sign-in');
    resetExpectedSignOut(); order.length = 0;
    await signOutThisAccount({ sessionId: 's1', otherSessions: [{ id: 's2', status: 'active' }], signOut: sign, setActive: async () => { throw new Error('x'); }, navigate: nav, clear });
    eq(order, [`signOut:s1:${AUTH_ROUTES.afterSignIn}`, 'clear', `nav:${AUTH_ROUTES.signIn}`], 'setActive rejects: still clear and go to sign-in, no error');
    resetExpectedSignOut(); order.length = 0;
    let threw = false;
    try { await signOutThisAccount({ sessionId: 's1', otherSessions: [{ id: 's2', status: 'active' }], signOut: async () => { throw new Error('x'); }, setActive, navigate: nav, clear }); } catch { threw = true; }
    ok(threw && !isExpectedSignOut() && order.length === 0, 'rejection: flag reset, nothing cleared or navigated, error rethrown');
    await signOutAllAccounts(async o => { order.push(`all:${JSON.stringify(o)}`); }, nav, clear);
    eq(order, ['clear', `all:${JSON.stringify({ redirectUrl: AFTER_SIGN_OUT_URL })}`, 'clear', `nav:${AFTER_SIGN_OUT_URL}`], 'all accounts: no sessionId, clear after, hard navigate');
}
ok(/isExpectedSignOut\(\)/.test(guard) && /guardAction\(/.test(guard), 'SessionGuard honours the expected-sign-out flag');

console.log(`verify_sign_out: ${passed} checks passed`);
