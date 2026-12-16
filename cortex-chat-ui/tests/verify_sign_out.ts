/**
 * S2-92 (2026-11-19): sign out and sign back in. Design:
 * documents/architecture/sign-out-and-sign-in-design-2026-11-18.md. Run: `npm test`.
 *
 * Behaviour checks on lib/session-state.ts (pure), plus source checks that every signed-in page
 * has the account menu, routes come from config, and the dashboard never restores another user's
 * chat and graph.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import {
    AFTER_SIGN_OUT_URL, AUTH_ROUTES, PUBLIC_ROUTES, STORAGE_KEYS, USER_SESSION_STORAGE_KEYS,
    clearUserClientState, guardAction, isExpectedSignOut, isPublicPath, markExpectedSignOut, resetExpectedSignOut, bfcacheRecovery, ownerKeyFromToken, armStuckTimer, isLocalPath, SIGN_OUT_STUCK_MS, SignOutNavigationError, signOutSession, ownedDashboardState, registerUserStateClearer, sessionOwnerKey, sessionTransition, shouldPersistDashboard,
} from '../lib/session-state.ts';
import type { ClerkSignOut } from '../lib/session-state.ts';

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
ok(/signOutSession\(\{ signOut, hasSession: .*navigate: hardNavigate \}\)/.test(menu) && !/signOut\(\{ redirectUrl/.test(menu), 'Sign out ends the single session, no sessionId');
ok(!/signedInSessions|sessionId|chooseAccount|signOutAll|Sign out of all/.test(menu + read('lib/session-state.ts') + read('config/auth-session.json')), 'no multi-session UI or logic (R13: one account per browser profile)');
ok(/disabled=\{!loaded \|\| !session \|\| pending\}/.test(menu) && /location\.replace\(url\)/.test(menu), 'button waits for Clerk loaded; navigation uses location.replace');
ok(/if \(pending\) return/.test(menu), 'pending ignores repeat clicks');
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

// ── Sign-out (design 2026-12-16 R13) ─────────────────────────────────────
eq(sessionTransition('user_A:', 'user_B:', '/dashboard'), 'clear-and-reload', 'A to B same tab: clear-and-reload');
eq(sessionTransition('user_A:', null, '/dashboard'), 'clear-and-redirect', 'A to nobody on protected path: clear-and-redirect');
eq(guardAction('clear-and-redirect', true), 'clear', 'expected sign-out: redirect suppressed, still clears');
eq(guardAction('clear-and-reload', true), 'clear-and-reload', 'user/org change during a sign-out still reloads (never downgraded)');
eq(guardAction('clear-and-reload', false), 'clear-and-reload', 'unexpected change: reload kept');
eq(guardAction('none', true), 'none', 'no transition: nothing');
ok(!isExpectedSignOut(), 'flag unset on fresh module load');
markExpectedSignOut(); ok(isExpectedSignOut(), 'flag set'); resetExpectedSignOut();
{
    const order: string[] = [];
    let clerkNavigated = false;
    let lastCall: unknown[] = [];
    // Fake Clerk: runs the callback INSTEAD of navigating, as clerk-js executeSignOut does.
    const sign: ClerkSignOut = async cb => { lastCall = [cb]; order.push('signOut'); if (typeof cb === 'function') await cb(); else clerkNavigated = true; };
    const nav = (u: string) => order.push(`nav:${u}`);
    const clear = () => order.push('clear');
    const log = () => order.push('log');
    const reset = () => { resetExpectedSignOut(); order.length = 0; };
    await signOutSession({ hasSession: async () => true, signOut: sign, navigate: nav, clear, log });
    eq(order, ['signOut', 'clear', `nav:${AFTER_SIGN_OUT_URL}`], 'last session: signOut, clear, navigate (no clear before, finish runs once)');
    ok(!clerkNavigated && typeof lastCall[0] === 'function' && lastCall.length === 1, 'signOut gets only a function callback: Clerk does not navigate');
    ok(isExpectedSignOut(), 'flag stays set on success (navigation resets it)'); reset();
    reset();
    {   // clear + navigate happen INSIDE the Clerk callback, before signOut returns
        let navInside = false;
        await signOutSession({ hasSession: async () => true, signOut: async cb => { await cb(); navInside = order.includes(`nav:${AFTER_SIGN_OUT_URL}`); }, navigate: nav, clear, log });
        ok(navInside, 'clear and navigate run inside the signOut callback'); reset();
    }
    // navigate throws: fallback assign; both throw: flag reset and a navigation error, never stuck
    await signOutSession({ hasSession: async () => true, signOut: sign, navigate: () => { throw new Error('n'); }, navigateFallback: u => order.push(`fallback:${u}`), clear, log });
    ok(order.includes(`fallback:${AFTER_SIGN_OUT_URL}`), 'navigate throws: falls back to the replace-style navigation to AFTER_SIGN_OUT_URL'); reset();
    let navErr: unknown = null;
    try { await signOutSession({ hasSession: async () => true, signOut: sign, navigate: () => { throw new Error('n'); }, navigateFallback: () => { throw new Error('f'); }, reload: () => order.push('reload'), clear, log }); } catch (e) { navErr = e; }
    ok(navErr instanceof SignOutNavigationError && !isExpectedSignOut() && order.includes('reload'), 'both navigations fail: reload (proxy.ts redirects), flag reset, navigation error surfaced'); reset();
    // signOut rejects AFTER the callback ran (session removed): no failure reported, flag kept
    let late = false;
    try { await signOutSession({ hasSession: async () => true, signOut: async cb => { await cb(); throw new Error('late'); }, navigate: nav, clear, log }); } catch { late = true; }
    ok(!late && isExpectedSignOut(), 'rejection after removal: logged, not reported as still signed in, flag kept'); reset();
    // Clerk resolves without calling the callback: we finish ourselves
    await signOutSession({ hasSession: async () => true, signOut: async () => { order.push('signOut'); }, navigate: nav, clear, log });
    eq(order, ['signOut', 'clear', `nav:${AFTER_SIGN_OUT_URL}`], 'callback not called by Clerk: finish step runs after signOut'); reset();
    // a throw in the finish step is not reported as a failed sign-out
    let threw = false;
    try { await signOutSession({ hasSession: async () => true, signOut: sign, navigate: nav, clear: () => { throw new Error('storage'); }, log }); } catch { threw = true; }
    ok(!threw && order.includes('log') && order.includes(`nav:${AFTER_SIGN_OUT_URL}`), 'clear throws after removal: logged, still navigates, not reported as sign out failed'); reset();
    const reject: ClerkSignOut = async () => { throw new Error('x'); };
    threw = false;
    try { await signOutSession({ hasSession: async () => true, signOut: reject, navigate: nav, clear, log }); } catch { threw = true; }
    ok(threw && !isExpectedSignOut() && order.length === 0, 'single: signOut rejects: nothing cleared or navigated, flag reset, error rethrown'); reset();
    {   // Clerk rejects before the callback, but the session is already gone: finish instead of "still signed in"
        order.length = 0;
        let thrown = false;
        try { await signOutSession({ signOut: async () => { throw new Error('network'); }, hasSession: async () => false, navigate: nav, clear, log }); } catch { thrown = true; }
        ok(!thrown && order.includes('clear') && order.includes(`nav:${AFTER_SIGN_OUT_URL}`), 'signOut rejects but no session remains: clear and navigate, no error'); reset();
        order.length = 0; thrown = false;
        try { await signOutSession({ signOut: async () => { throw new Error('network'); }, hasSession: async () => { throw new Error('offline'); }, navigate: nav, clear, log }); } catch { thrown = true; }
        ok(thrown && order.length === 0 && !isExpectedSignOut(), 'signOut rejects and the check fails: treated as still signed in, rethrown'); reset();
    }
    const own = sessionOwnerKey('user_A', 'org_1');
    eq(bfcacheRecovery({ persisted: true, pageOwner: null, currentOwner: null }), 'none', 'public page restored: nothing');
    eq(bfcacheRecovery({ persisted: false, pageOwner: own, currentOwner: null }), 'none', 'normal pageshow: nothing');
    eq(bfcacheRecovery({ persisted: true, pageOwner: own, currentOwner: own }), 'none', 'restored, same owner still signed in: nothing');
    eq(bfcacheRecovery({ persisted: true, pageOwner: own, currentOwner: null }), 'reload', 'restored non-signing-out page whose session ended: reload');
    eq(bfcacheRecovery({ persisted: true, pageOwner: own, currentOwner: sessionOwnerKey('user_B', null) }), 'reload', 'restored page, another user now: reload');
    markExpectedSignOut();
    eq(bfcacheRecovery({ persisted: true, pageOwner: own, currentOwner: own }), 'reload', 'restore during a sign-out: reload'); ok(!isExpectedSignOut(), 'restore resets the flag');
    markExpectedSignOut(); eq(bfcacheRecovery({ persisted: false, pageOwner: own, currentOwner: own }), 'none', 'non-persisted pageshow keeps the flag'); ok(isExpectedSignOut(), 'flag kept'); reset();
}
{
    const tok = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
    eq(ownerKeyFromToken(tok({ sub: 'user_A', org_id: 'org_1' })), sessionOwnerKey('user_A', 'org_1'), 'token owner: user + org_id claim');
    eq(ownerKeyFromToken(tok({ sub: 'user_A', o: { id: 'org_1' } })), sessionOwnerKey('user_A', 'org_1'), 'token owner: v2 o.id claim');
    eq(ownerKeyFromToken(tok({ sub: 'user_B' })), sessionOwnerKey('user_B', null), 'token owner: personal workspace');
    eq(ownerKeyFromToken(null), null, 'no token: no owner');
    eq(ownerKeyFromToken('garbage'), null, 'unreadable token: no owner (fail closed)');
    eq(ownerKeyFromToken(tok({ nosub: 1 })), null, 'token without sub: no owner');
    // user A's frozen page, user B signed in elsewhere: the fresh token says B, so the page must reload
    eq(bfcacheRecovery({ persisted: true, pageOwner: sessionOwnerKey('user_A', null), currentOwner: ownerKeyFromToken(tok({ sub: 'user_B' })) }), 'reload', 'bfcache restore after another user signed in: reload');
}
{   // frozen hook values must not decide the restore check
    const g = read('components/SessionGuard.tsx');
    ok(/ownerKeyFromToken\(fresh\)/.test(g) && !/sessionOwnerKey\(u, o\)/.test(g), 'bfcache owner comes from the fresh token claims, not the frozen userId/orgId');
}
ok(/pageshow/.test(guard) && /bfcacheRecovery/.test(guard), 'SessionGuard recovers from bfcache restore');
ok(/isExpectedSignOut\(\)/.test(guard) && /guardAction\(/.test(guard), 'SessionGuard honours the expected-sign-out flag');

{   // evaluate the real next.config headers(), not a grep
    const nextConfig = (await import('../next.config.ts')).default;
    const headers = await nextConfig.headers!();
    for (const path of JSON.parse(read('config/auth-session.json')).signedInPaths as string[]) {
        const rule = headers.find(h => h.source === path);
        ok(!!rule && rule.headers.some(h => h.key === 'Cache-Control' && h.value === 'no-store'), `${path} is served Cache-Control: no-store`);
    }
}
{   // every app page is either public or listed as signed-in (fail loudly when a new page is added)
    const signedIn: string[] = JSON.parse(read('config/auth-session.json')).signedInPaths;
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(`${d}/${e.name}`) : e.name === 'page.tsx' ? [d] : []);
    const routeOf = (dir: string) => '/' + dir.replace(/^app\/?/, '').split('/').filter(seg => !/^\(.*\)$/.test(seg) && !seg.startsWith('@')).join('/').replace(/\/?\[\[?\.\.\.[^\]]+\]?\]/g, '').replace(/\[[^\]]+\]/g, 'x');
    const covered = (r: string) => signedIn.some(p => p.endsWith('/:path*') ? r === p.slice(0, -7) || r.startsWith(p.slice(0, -6)) : r === p);
    for (const dir of walk('app')) {
        const r = routeOf(dir).replace(/\/$/, '') || '/';
        ok(isPublicPath(r) || covered(r), `page ${r} is public or served no-store (signedInPaths)`);
    }
}
ok(!/log\('[^']*', e2?\)/.test(read('lib/session-state.ts')), 'sign-out logs only message/code, never the raw error object');
ok(isLocalPath('/sign-in') && !isLocalPath('//evil.com') && !isLocalPath('/\\evil.com') && !isLocalPath('https://evil.com') && !isLocalPath('sign-in'), 'routes are validated as local paths (no "//", no "/\\")');
ok(!/MINIMUM_ROUTES/.test(read('lib/session-state.ts')), 'required route names live in config only');
{
    const cfg = JSON.parse(read('config/auth-session.json'));
    ok(['signIn', 'signUp', 'afterSignIn', 'afterSignUp', 'signedOutParam'].every(k => cfg.requiredRoutes.includes(k)), 'config requiredRoutes lists the core routes');
    ok(SIGN_OUT_STUCK_MS === cfg.signOutStuckMs && SIGN_OUT_STUCK_MS > 0, 'stuck timeout comes from config');
    const fired: string[] = []; let cb: (() => void) | null = null;
    markExpectedSignOut();
    const cancel = armStuckTimer(() => fired.push('stuck'), 5, f => { cb = f; return 1; }, () => fired.push('cancelled'));
    ok(!isExpectedSignOut() === false && fired.length === 0, 'stuck timer armed: nothing yet');
    cb!(); ok(!isExpectedSignOut() && fired[0] === 'stuck', 'page still alive after the timeout: flag reset, onStuck called');
    cancel(); ok(fired.includes('cancelled'), 'timer can be cancelled');
    const menu2 = read('components/AccountMenu.tsx');
    ok(/armStuckTimer\(/.test(menu2) && /SIGN_OUT_STUCK_ERROR/.test(menu2), 'AccountMenu re-enables the button with an error when the page did not leave');
    ok(/userButtonPopoverActionButton__signOut: \{ display: 'none' \}/.test(menu2) && /appearance=\{HIDE_CLERK_SIGN_OUT\}/.test(menu2), "Clerk's own UserButton Sign out item is hidden (single sign-out path)");
    ok(!/justify-between[^\n]*\n(?:(?!<\/div>).*\n)*?\s*\{errorNote\}/.test(menu2.split("layout === 'header'")[2] ?? ''), 'sidebar error note is not inside the justify-between row');
    const g2 = read('components/SessionGuard.tsx');
    ok(g2.indexOf('const pageOwner = prevUserId.current') > 0 && g2.indexOf('const pageOwner') < g2.indexOf('await latest.current.getToken'), 'bfcache pageOwner is captured before the await');
}

console.log(`verify_sign_out: ${passed} checks passed`);
