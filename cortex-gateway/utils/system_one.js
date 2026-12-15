'use strict';
/**
 * System One routing classifier interface (design documents/architecture/system-one-routing-design-2026-11-30.md
 * §2, §2.1; task S1-1). Built, NOT wired: nothing in index.js or routing_v2.js calls it yet.
 *
 *   decide({ text }, opts) → {
 *     source: 'system_one' | 'fallback',
 *     action: 'accept' | 'cross' | 'system_two' | 'clarify' | 'fallback_v2',
 *     mode, domains, top_p, margin, provider, model_version, latency_ms, reason?, route? }
 *
 * `text` is the DELEXICALISED question (utils/delexicalise.js): providers never see names. The provider is chosen in
 * config/system_one.json; 'off' (default) and any timeout, error or malformed output fall back to the routing v2
 * route the caller passes in (`fallbackRoute`), so a question never fails because of System One.
 * Access is never decided here (Invariant 13): routing only, after AP-30-filtered name resolution.
 *
 * Providers implement `async decide({ text }, { signal }) → { mode: {m: p}, domains: {d: p}, model_version, input_tokens? }`.
 * Routing roles are never passed to a provider (B7).
 * 'own' (S1-5) and 'jev' (S1-7) are stubs until built.
 */
const BASE_CFG = require('../config/system_one.json');
const jevApi = require('./system_one_jev');
const { contentDomainIds, externalSignal } = require('./domain_ids');
const { logEvent, LOG_EVENTS } = require('./log_event');

const DOMAINS = contentDomainIds().map(externalSignal);
const PROVIDER_OFF = 'off';
const ACTIONS = Object.freeze({ ACCEPT: 'accept', CROSS: 'cross', FALLBACK_V2: 'fallback_v2' });
const SOURCES = Object.freeze({ SYSTEM_ONE: 'system_one', FALLBACK: 'fallback' });
const REASONS = Object.freeze({ OFF: 'off', NOT_IN_AUDIENCE: 'not_in_audience', TIMEOUT: 'timeout', ERROR: 'error',
                                INVALID_OUTPUT: 'invalid_output', NO_DOMAIN: 'no_domain', NOT_CONFIGURED: 'not_configured',
                                CIRCUIT_OPEN: 'circuit_open', BUDGET: 'budget', TOO_LONG: 'too_long' });
const MODE_SINGLE = 'single';
const MODE_CROSS = 'cross';
const AUDIENCE_ALL = 'all';
const DOMAINLESS_ACCEPT_MODES = new Set(['clarify', 'out_of_scope', 'discovery', 'bridge']);   // may be accepted with no likely domain

const isProb = p => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1;

/** Throws on a config that would route wrongly; run at load and by tests. */
function validateConfig(cfg) {
    const problems = [];
    if (!cfg.providers.includes(cfg.provider)) problems.push(`provider "${cfg.provider}" not in providers`);
    if (!cfg.audiences.includes(cfg.audience)) problems.push(`audience "${cfg.audience}" not in audiences`);
    for (const k of ['accept', 'min_margin', 'domain_include']) if (!isProb(cfg[k])) problems.push(`${k} must be within 0..1`);
    const posInt = v => Number.isInteger(v) && v > 0;
    if (!posInt(cfg.daily_token_budget)) problems.push('daily_token_budget must be a positive integer');
    if (!posInt(cfg.max_question_chars)) problems.push('max_question_chars must be a positive integer');
    const cb = cfg.circuit_breaker || {};
    if (!['failures', 'window_ms', 'open_ms'].every(k => posInt(cb[k]))) problems.push('circuit_breaker needs positive integers failures, window_ms, open_ms');
    for (const k of ['out_of_scope_phrase', 'clarify_question']) if (typeof cfg[k] !== 'string' || !cfg[k].trim()) problems.push(`${k} must be a non-empty string`);
    for (const [prov, t] of Object.entries(cfg.provider_thresholds || {})) {
        if (!cfg.providers.includes(prov)) problems.push(`provider_thresholds: unknown provider "${prov}"`);
        for (const [k, v] of Object.entries(t)) {
            if (!['accept', 'min_margin', 'domain_include'].includes(k) || !isProb(v)) problems.push(`provider_thresholds.${prov}.${k} invalid`);
        }
    }
    if (!(Number.isInteger(cfg.timeout_ms) && cfg.timeout_ms > 0)) problems.push('timeout_ms must be a positive integer');
    for (const m of cfg.modes) {
        if (!cfg.escalation_actions.includes(cfg.escalation[m])) problems.push(`escalation for "${m}" missing or unknown`);
    }
    for (const role of cfg.role_priority) if (!cfg.placeholders[role]) problems.push(`no placeholder for role "${role}"`);
    if (problems.length) throw new Error(`config/system_one.json: ${problems.join('; ')}`);
    return true;
}
validateConfig(BASE_CFG);

/** Config with the env kill switch and the per-provider thresholds applied (R4-Q2). */
function effectiveConfig(base = BASE_CFG, env = process.env) {
    const asked = env.SYSTEM_ONE_PROVIDER;
    let provider = base.provider;
    if (asked !== undefined && asked !== '') {
        // Kill switch: an unknown value means "someone tried to change it" → off, loudly (never keep sending).
        if (base.providers.includes(asked)) provider = asked;
        else { console.error(`[SYSTEM1] SYSTEM_ONE_PROVIDER="${asked}" is not one of ${base.providers.join('|')}: System One OFF`); provider = PROVIDER_OFF; }
    }
    let audience = base.audience;
    const askedAudience = env.SYSTEM_ONE_AUDIENCE;   // roll back to owner-only without a build
    if (askedAudience !== undefined && askedAudience !== '') {
        if (base.audiences.includes(askedAudience)) audience = askedAudience;
        else { console.error(`[SYSTEM1] SYSTEM_ONE_AUDIENCE="${askedAudience}" is not one of ${base.audiences.join('|')}: owner only`); audience = 'owner'; }
    }
    return { ...base, provider, audience, ...((base.provider_thresholds || {})[provider] || {}) };
}
const CFG = effectiveConfig();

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
    if (topMode === MODE_SINGLE && domains.length > 1) return { ...base, mode: MODE_CROSS, action: ACTIONS.ACCEPT };   // confident: search each likely domain
    return { ...base, mode: topMode, action: ACTIONS.ACCEPT };
}

/**
 * Whether System One may run for this asker at all (decides the cache tag too, so never per-turn facts).
 * Guests never (D-61: TypeSafe never receives guest questions); full routing v2 required (Jev upgrades its route).
 */
function configuredFor({ guest, routingV2On, isOwner } = {}, cfg = CFG) {
    return cfg.provider !== PROVIDER_OFF && guest !== true && Boolean(routingV2On) && inAudience({ isOwner }, cfg);
}

/** Whether System One applies to this asker (rollout audience, like ROUTING_V2=owner). */
function inAudience({ isOwner }, cfg = CFG) {
    return cfg.audience === AUDIENCE_ALL || Boolean(isOwner);
}

const notBuilt = name => ({ async decide() { throw new Error(`System One provider "${name}" is not built for production`); } });

/** Production Jev provider (B1/B2: key only from the env mounted from Secret Manager; no default). */
function jevProvider(env = process.env, fetchImpl) {
    return {
        get configured() { return Boolean(env[jevApi.KEY_ENV]); },
        async decide({ text }, { signal } = {}) {
            return jevApi.callJev(text, { key: env[jevApi.KEY_ENV], fetch: fetchImpl, signal });
        },
    };
}
const DEFAULT_PROVIDERS = Object.freeze({ own: notBuilt('own'), jev: jevProvider() });

/** Per-instance circuit breaker (jev-wiring §3.2): N failures in a window → skip the provider for open_ms. */
function createBreaker({ failures, window_ms: windowMs, open_ms: openMs } = {}, now = Date.now) {
    let recent = [];
    let openUntil = 0;
    return {
        isOpen: () => now() < openUntil,
        success: () => { recent = []; },
        failure() {
            const t = now();
            recent = recent.filter(x => t - x < windowMs).concat(t);
            if (recent.length >= failures) { openUntil = t + openMs; recent = []; return true; }
            return false;
        },
    };
}
const BREAKER = createBreaker(CFG.circuit_breaker);

/** Deadline that also aborts the request (B8): the socket is cancelled, not only the wait. */
async function withDeadline(run, ms) {
    const ctl = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => { timer = setTimeout(() => { ctl.abort(); reject(Object.assign(new Error('timeout'), { timeout: true })); }, ms); });
    try {
        return await Promise.race([run(ctl.signal), expired]);   // race: a provider that ignores the signal still times out
    } catch (err) {
        if (ctl.signal.aborted) throw Object.assign(new Error('timeout'), { timeout: true });
        throw err;
    } finally { clearTimeout(timer); }
}

/**
 * @param {{text: string}} input  delexicalised text only
 * @param {{fallbackRoute?: object, isOwner?: boolean, userType?: string, cfg?: object,
 *          providers?: object, log?: Function, now?: () => number, breaker?: object, budget?: object}} [opts]
 */
async function decide({ text } = {}, opts = {}) {
    const cfg = opts.cfg || CFG;
    const providers = opts.providers || DEFAULT_PROVIDERS;
    const now = opts.now || Date.now;
    const sink = opts.log;   // undefined → console.log (logEvent default)
    const started = now();
    const done = r => {
        logEvent(LOG_EVENTS.SYSTEM_ONE_DECIDED, { provider: cfg.provider, model_version: r.model_version, source: r.source,
                 action: r.action, mode: r.mode, top_p: r.top_p, margin: r.margin, domains: r.domains, reason: r.reason,
                 latency_ms: r.latency_ms, input_tokens: r.input_tokens, user_type: opts.userType }, sink);   // tokens → FinOps
        return r;
    };
    const fallback = reason => done({ source: SOURCES.FALLBACK, action: ACTIONS.FALLBACK_V2, reason, provider: cfg.provider,
                                      route: opts.fallbackRoute || null, latency_ms: now() - started });

    if (cfg.provider === PROVIDER_OFF) return fallback(REASONS.OFF);
    if (!inAudience({ isOwner: opts.isOwner }, cfg)) return fallback(REASONS.NOT_IN_AUDIENCE);
    const provider = providers[cfg.provider];
    if (!provider || provider.configured === false) return fallback(REASONS.NOT_CONFIGURED);
    const breaker = opts.breaker || BREAKER;
    if (breaker.isOpen()) return fallback(REASONS.CIRCUIT_OPEN);
    const q = String(text || '');
    if (cfg.max_question_chars && q.length > cfg.max_question_chars) return fallback(REASONS.TOO_LONG);
    // Budget (B4): reserve the estimate atomically BEFORE the call; settle to billed tokens after; refund when nothing
    // can have been billed (an HTTP 4xx other than 429). Unreadable budget → do not spend.
    const budget = opts.budget;   // { reserve(n): Promise<boolean>, adjust(delta): Promise }
    const estimate = jevApi.estimateTokens(q);
    let out;
    try {
        // One deadline covers the budget reservation AND the call: a slow Redis can never add more than timeout_ms.
        // roles are never sent (B7); providers receive only the delexicalised text.
        out = await withDeadline(async signal => {
            let ok;
            try { ok = !budget || await budget.reserve(estimate); } catch { ok = false; }   // unreadable → do not spend
            if (!ok) throw Object.assign(new Error('budget'), { budget: true });
            return provider.decide({ text: q }, { signal });
        }, cfg.timeout_ms);
        breaker.success();
    } catch (err) {
        if (err && err.budget) return fallback(REASONS.BUDGET);
        if (breaker.failure()) logEvent(LOG_EVENTS.SYSTEM_ONE_BREAKER_OPEN, { provider: cfg.provider, failures: cfg.circuit_breaker.failures, open_ms: cfg.circuit_breaker.open_ms }, sink);
        const notBilled = err && err.status >= 400 && err.status < 500 && err.status !== 429;
        if (budget && notBilled) budget.adjust(-estimate).catch(() => {});
        return fallback(err && err.timeout ? REASONS.TIMEOUT : REASONS.ERROR);
    }
    if (budget && out && Number.isFinite(out.input_tokens)) budget.adjust(out.input_tokens - estimate).catch(() => {});
    if (!checkOutput(out, cfg)) return fallback(REASONS.INVALID_OUTPUT);
    const verdict = confidenceRule(out, cfg);
    // A search mode with no likely domain → v2 decides. clarify/out_of_scope/discovery need no domain; bridge may take
    // v2's domains (system_one_apply.js decides).
    if (verdict.action === ACTIONS.ACCEPT && !verdict.domains.length && !DOMAINLESS_ACCEPT_MODES.has(verdict.mode)) {
        return fallback(REASONS.NO_DOMAIN);
    }
    return done({ source: SOURCES.SYSTEM_ONE, ...verdict, provider: cfg.provider, model_version: out.model_version || null,
                  input_tokens: Number.isFinite(out.input_tokens) ? out.input_tokens : undefined,
                  latency_ms: now() - started });
}

module.exports = { decide, configuredFor, confidenceRule, checkOutput, validateConfig, effectiveConfig, inAudience, createBreaker, jevProvider,
                   ACTIONS, SOURCES, REASONS, CONFIG: CFG };
