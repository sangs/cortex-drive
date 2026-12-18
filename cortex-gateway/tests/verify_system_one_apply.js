'use strict';
/** applySystemOne (jev-wiring-design-2026-12-14.md rev 3): Jev only upgrades v2 where v2 is weak. */
const assert = require('assert');
const { applySystemOne } = require('../utils/system_one_apply');
const { routeQuestion } = require('../utils/routing_v2');
const { buildRoutingLookups } = require('../utils/intent_classifier');
const S1 = require('../utils/system_one');
let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const NONE = { subject: [], topic: [], container: [] };
const v2 = (mode, domains = [], extra = {}) => ({ mode, domains, roles: NONE, domain_scores: {}, content_kind: null, ...extra });
const jev = (mode, domains = [], action = 'accept') => ({ source: 'system_one', action, mode, domains });
const named = { roles: { subject: [], topic: ['graph databases'], container: [] } };

(async () => {
    // Fallback / escalation → v2 unchanged
    const base = v2('discovery');
    eq(applySystemOne(base, { source: 'fallback', action: 'fallback_v2' }), base, 'fallback → v2');
    eq(applySystemOne(base, jev('cross', ['career', 'podcast'], 'cross')), base, 'escalation (not accept) → v2');
    // Protected v2 facts
    for (const m of ['small_talk', 'overview', 'bridge', 'out_of_scope', 'clarify']) {
        const r = v2(m, m === 'bridge' ? ['career', 'podcast'] : []);
        eq(applySystemOne(r, jev('single', ['podcast'])), r, `v2 ${m} is protected`);
    }
    const nd = v2('discovery', [], { ...named, no_data: true });
    eq(applySystemOne(nd, jev('single', ['podcast'])), nd, 'v2 no_data (coverage fact) is protected');
    // Patterns 1–2: named single/cross never overridden by Jev single/cross/clarify/out_of_scope
    const p1 = v2('single', ['podcast'], named);
    for (const m of ['cross', 'clarify', 'out_of_scope', 'single']) eq(applySystemOne(p1, jev(m, ['career', 'podcast'])), p1, `named v2 single kept against Jev ${m}`);
    // Bridge upgrade
    const cr = v2('cross', ['career', 'podcast'], named);
    let r = applySystemOne(cr, jev('bridge', ['career', 'podcast']));
    eq([r.mode, r.domain, r.domains, r.source, r.roles], ['bridge', 'cross_domain', ['career', 'podcast'], 'system_one', named.roles], 'v2 cross + Jev bridge → bridge (v2 roles kept)');
    eq(applySystemOne(p1, jev('bridge', ['career', 'podcast'])), p1, 'named v2 single is not turned into bridge');
    r = applySystemOne(v2('cross', ['career', 'podcast']), jev('bridge', ['career']));
    eq(r.domains, ['career', 'podcast'], 'Jev bridge with one domain uses v2\'s two');
    // Out of scope / clarify only where v2 had nothing named
    r = applySystemOne(v2('discovery'), jev('out_of_scope'));
    eq([r.mode, r.out_of_scope, r.source], ['out_of_scope', S1.CONFIG.out_of_scope_phrase, 'system_one'], 'discovery + Jev out_of_scope → early answer wording');
    r = applySystemOne(v2('single', ['career']), jev('clarify'));
    eq([r.mode, r.clarify.kind, r.clarify.options], ['clarify', 'system_one', []], 'unnamed v2 single + Jev clarify → clarify, no choice path');
    // single/cross only over v2 discovery
    r = applySystemOne(v2('discovery'), jev('single', ['podcast']));
    eq([r.mode, r.domain, r.confident], ['single', 'podcast', true], 'discovery + Jev single → single with domain and confident set');
    r = applySystemOne(v2('discovery'), jev('cross', ['podcast']));
    eq(r.mode, 'discovery', 'Jev cross with one domain → v2 unchanged');
    r = applySystemOne(v2('discovery'), jev('cross', ['podcast', 'website']));
    eq([r.mode, r.domain, r.domains], ['cross', 'cross_domain', ['podcast', 'website']], 'discovery + accepted Jev cross (2 domains) → cross');
    eq(applySystemOne(v2('cross', ['career', 'podcast']), jev('single', ['podcast'])).mode, 'cross', 'v2 cross kept against Jev single');
    eq(applySystemOne(v2('discovery'), jev('discovery')).mode, 'discovery', 'Jev discovery → v2 unchanged');
    // The three query-contract examples (real catalog) keep v2 whatever Jev says
    const L = buildRoutingLookups(require('../config/entity_catalog.json'));
    for (const q of ['Find episodes discussing graph databases', 'Show career map of Sangeetha Ramadurai',
                     "How did Sangeetha's thought leadership influence Cortex-Drive?"]) {
        const route = await routeQuestion(q, L, {});
        for (const m of ['single', 'cross', 'clarify', 'out_of_scope', 'discovery']) {
            const out = applySystemOne(route, jev(m, ['career', 'podcast']));
            eq([out.mode, out.domains], [route.mode, route.domains], `contract "${q}" unchanged by Jev ${m}`);
        }
    }
    // Guests never run the bridge plan (D-62, AP-26) nor reach Jev (D-61): the gates stay in the /query source.
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'index.js'), 'utf8');
    assert.ok(/req\.guestAuth !== true && bridgePlanFor\(/.test(src), 'bridge plan gate excludes guests'); passed++;
    assert.ok(/systemOneConfiguredFor\(userId, \{ guest: req\.guestAuth === true \}\)/.test(src), 'Jev gate passes the guest flag'); passed++;
    console.log(`verify_system_one_apply: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
