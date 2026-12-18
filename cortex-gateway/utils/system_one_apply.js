'use strict';
/**
 * When System One (Jev) may change routing v2's route — design documents/architecture/jev-wiring-design-2026-12-14.md
 * revision 3 (D-59). Pure. Jev only UPGRADES v2 where v2 is weak; v2's grounded facts and named single/cross routes
 * (query-contract patterns 1–2) are never overridden. Routes are built with v2's own result(), so index.js and cross
 * mode read the same fields as today. Access is never decided here (Invariant 13): every search still runs under the
 * asker's allowlist.
 */
const { result, enabled } = require('./routing_v2');
const S1 = require('./system_one');

const SOURCE = 'system_one';
const PROTECTED_V2_MODES = new Set(['small_talk', 'overview', 'bridge', 'out_of_scope', 'clarify']);
const MIN_DOMAINS = Object.freeze({ single: 1, cross: 2, bridge: 2 });

/** v2 found a name from the asker's catalog (person, topic or container title) — a grounded hit. */
const hasGroundedName = r => Boolean(r.roles && ((r.roles.subject || []).length || (r.roles.topic || []).length
                                                  || (r.roles.container || []).length));
const extras = v2 => ({ domain_scores: v2.domain_scores || {}, roles: v2.roles || { subject: [], topic: [], container: [] },
                        content_kind: v2.content_kind || null, source: SOURCE });

/**
 * @param {object} v2        routeQuestion(...) result
 * @param {object} decision  system_one.decide(...) result
 * @param {object} cfg       system_one config (wording)
 * @returns {object} the route to use (v2 itself when unchanged)
 */
function applySystemOne(v2, decision, cfg = S1.CONFIG) {
    if (!v2 || !decision || decision.source !== S1.SOURCES.SYSTEM_ONE || decision.action !== S1.ACTIONS.ACCEPT) return v2;
    if (PROTECTED_V2_MODES.has(v2.mode) || v2.no_data || v2.coverage_unavailable || v2.clarify) return v2;
    const vm = v2.mode;                              // single | cross | discovery
    const free = !hasGroundedName(v2);               // v2 found nothing from the catalog
    const jevDomains = (decision.domains || []).filter(enabled);
    const domainsFor = m => (jevDomains.length >= MIN_DOMAINS[m] ? jevDomains
        : m === 'bridge' && (v2.domains || []).length >= 2 ? v2.domains : null);

    switch (decision.mode) {
        case 'bridge': {
            if (!(vm === 'cross' || free)) return v2;
            const ds = domainsFor('bridge');
            return ds ? result('bridge', ds, extras(v2)) : v2;
        }
        case 'out_of_scope':
            if (!(vm === 'discovery' || free)) return v2;
            return result('out_of_scope', [], { ...extras(v2), out_of_scope: cfg.out_of_scope_phrase });
        case 'clarify':
            if (!(vm === 'discovery' || free)) return v2;
            return result('clarify', [], { ...extras(v2), clarify: { question: cfg.clarify_question, kind: SOURCE, options: [] } });
        case 'single':
        case 'cross': {
            if (vm !== 'discovery') return v2;
            const ds = domainsFor(decision.mode);
            if (!ds) return v2;
            return result(ds.length > 1 ? 'cross' : 'single', ds, extras(v2));   // several likely domains → search each (cross)
        }
        default:
            return v2;                               // discovery and anything unknown: v2 unchanged
    }
}

module.exports = { applySystemOne, hasGroundedName, PROTECTED_V2_MODES, SOURCE };
