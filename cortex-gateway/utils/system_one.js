'use strict';
/**
 * System One routing classifier interface (design documents/architecture/system-one-routing-design-2026-11-30.md
 * §2, §2.1; task S1-1). Built, NOT wired: nothing in index.js or routing_v2.js calls it yet.
 *
 *   decide({ text, roles }, opts) → {
 *     source: 'system_one' | 'fallback',
 *     action: 'accept' | 'cross' | 'system_two' | 'clarify' | 'fallback_v2',
 *     mode, domains, top_p, margin, provider, model_version, latency_ms, reason?, route? }
 *
 * `text` is the DELEXICALISED question (utils/delexicalise.js): providers never see names. The provider is chosen in
 * config/system_one.json; 'off' (default) and any timeout, error or malformed output fall back to the routing v2
 * route the caller passes in (`fallbackRoute`), so a question never fails because of System One.
 * Access is never decided here (Invariant 13): routing only, after AP-30-filtered name resolution.
 *
 * Providers implement `async decide({ text, roles }) → { mode: {m: p}, domains: {d: p}, model_version }`.
 * 'own' (S1-5) and 'jev' (S1-7) are stubs until built.
 */
const CFG = require('../config/system_one.json');
const { contentDomainIds, externalSignal } = require('./domain_ids');
const { logEvent, LOG_EVENTS } = require('./log_event');

const DOMAINS = contentDomainIds().map(externalSignal);
const PROVIDER_OFF = 'off';
const ACTIONS = Object.freeze({ ACCEPT: 'accept', CROSS: 'cross', FALLBACK_V2: 'fallback_v2' });
const SOURCES = Object.freeze({ SYSTEM_ONE: 'system_one', FALLBACK: 'fallback' });
const REASONS = Object.freeze({ OFF: 'off', NOT_IN_AUDIENCE: 'not_in_audience', TIMEOUT: 'timeout', ERROR: 'error',
                                INVALID_OUTPUT: 'invalid_output', NO_DOMAIN: 'no_domain' });
const MODE_SINGLE = 'single';
const MODE_CROSS = 'cross';
const AUDIENCE_ALL = 'all';

const isProb = p => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1;

/** Throws on a config that would route wrongly; run at load and by tests. */
function validateConfig(cfg) {
    const problems = [];
    if (!cfg.providers.includes(cfg.provider)) problems.push(`provider "${cfg.provider}" not in providers`);
    if (!cfg.audiences.includes(cfg.audience)) problems.push(`audience "${cfg.audience}" not in audiences`);
    for (const k of ['accept', 'min_margin', 'domain_include']) if (!isProb(cfg[k])) problems.push(`${k} must be within 0..1`);
    if (!(Number.isInteger(cfg.timeout_ms) && cfg.timeout_ms > 0)) problems.push('timeout_ms must be a positive integer');
    for (const m of cfg.modes) {
        if (!cfg.escalation_actions.includes(cfg.escalation[m])) problems.push(`escalation for "${m}" missing or unknown`);
    }
    for (const role of cfg.role_priority) if (!cfg.placeholders[role]) problems.push(`no placeholder for role "${role}"`);
    if (problems.length) throw new Error(`config/system_one.json: ${problems.join('; ')}`);
    return true;
}
validateConfig(CFG);

/** Sorted [key, p] pairs, highest first (ties by key for stable results). */
const ranked = probs => Object.entries(probs).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

/** Provider output → null when malformed (unknown keys, probabilities outside 0..1, missing modes). */
function checkOutput(out, cfg = CFG) {
    if (!out || typeof out !== 'object' || !out.mode || !out.domains) return null;
    const modeKeys = Object.keys(out.mode);
    const domainKeys = Object.keys(out.domains);
    if (!modeKeys.length || modeKeys.some(k => !cfg.modes.includes(k) || !isProb(out.mode[k]))) return null;
    if (domainKeys.some(k => !DOMAINS.includes(k) || !isProb(out.domains[k]))) return null;
    return out;
}

/**
 * The confidence rule (§2), pure. Accept the top mode when it is likely enough AND clearly ahead of the second;
 * otherwise the configured escalation for the mode it leaned towards. A 'single' decision with several likely
 * domains becomes 'cross' (search both rather than guess).
 */
function confidenceRule(out, cfg = CFG) {
    const modes = ranked(out.mode);
    const [topMode, topP] = modes[0];
    const margin = topP - (modes[1] ? modes[1][1] : 0);
    const domains = ranked(out.domains).filter(([, p]) => p >= cfg.domain_include).map(([d]) => d).sort();
    const base = { top_p: topP, margin, domains };
    if (topP < cfg.accept || margin < cfg.min_margin) return { ...base, mode: topMode, action: cfg.escalation[topMode] };
    if (topMode === MODE_SINGLE && domains.length > 1) return { ...base, mode: MODE_CROSS, action: ACTIONS.CROSS };
    return { ...base, mode: topMode, action: ACTIONS.ACCEPT };
}

/** Whether System One applies to this asker (rollout audience, like ROUTING_V2=owner). */
function inAudience({ isOwner }, cfg = CFG) {
    return cfg.audience === AUDIENCE_ALL || Boolean(isOwner);
}

const notBuilt = name => ({ async decide() { throw new Error(`System One provider "${name}" is not built yet`); } });
const DEFAULT_PROVIDERS = Object.freeze({ own: notBuilt('own'), jev: notBuilt('jev') });

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timeout: true })), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {{text: string, roles?: object}} input  delexicalised text + routing roles
 * @param {{fallbackRoute?: object, isOwner?: boolean, userType?: string, cfg?: object,
 *          providers?: object, log?: Function, now?: () => number}} [opts]
 */
async function decide({ text, roles } = {}, opts = {}) {
    const cfg = opts.cfg || CFG;
    const providers = opts.providers || DEFAULT_PROVIDERS;
    const now = opts.now || Date.now;
    const sink = opts.log;   // undefined → console.log (logEvent default)
    const started = now();
    const done = r => {
        logEvent(LOG_EVENTS.SYSTEM_ONE_DECIDED, { provider: cfg.provider, model_version: r.model_version, source: r.source,
                 action: r.action, mode: r.mode, top_p: r.top_p, margin: r.margin, domains: r.domains, reason: r.reason,
                 latency_ms: r.latency_ms, user_type: opts.userType }, sink);
        return r;
    };
    const fallback = reason => done({ source: SOURCES.FALLBACK, action: ACTIONS.FALLBACK_V2, reason, provider: cfg.provider,
                                      route: opts.fallbackRoute || null, latency_ms: now() - started });

    if (cfg.provider === PROVIDER_OFF) return fallback(REASONS.OFF);
    if (!inAudience({ isOwner: opts.isOwner }, cfg)) return fallback(REASONS.NOT_IN_AUDIENCE);
    let out;
    try {
        out = await withTimeout(providers[cfg.provider].decide({ text: String(text || ''), roles: roles || {} }), cfg.timeout_ms);
    } catch (err) {
        return fallback(err && err.timeout ? REASONS.TIMEOUT : REASONS.ERROR);
    }
    if (!checkOutput(out, cfg)) return fallback(REASONS.INVALID_OUTPUT);
    const verdict = confidenceRule(out, cfg);
    if (verdict.action === ACTIONS.ACCEPT && !verdict.domains.length && verdict.mode !== 'out_of_scope' && verdict.mode !== 'discovery') {
        return fallback(REASONS.NO_DOMAIN);   // a search mode with no likely domain: let routing v2 decide
    }
    return done({ source: SOURCES.SYSTEM_ONE, ...verdict, provider: cfg.provider, model_version: out.model_version || null,
                  latency_ms: now() - started });
}

module.exports = { decide, confidenceRule, checkOutput, validateConfig, inAudience, ACTIONS, SOURCES, REASONS, CONFIG: CFG };
