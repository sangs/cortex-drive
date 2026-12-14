'use strict';
/**
 * TypeSafe Jev provider (S1-7 adapter, evaluation use only, decisions D-2 / D-53). PAID. Refuses to start unless the
 * caller passes --allow-paid AND TYPESAFE_API_KEY is present in the environment. The key is read only for the
 * Authorization header, never logged, never written to a report. Sends the DELEXICALISED text; sending names needs the
 * separate --allow-names-egress flag (J3/B7: tenant text leaves our systems). A cost ceiling (--max-cost) stops the run.
 *
 * Request shape: docs.typesafe.ai/api/system-one.md (state + questions; choice and noul answers with probabilities).
 * Price: USD 0.042 per 1M input tokens, output free (docs.typesafe.ai/models.md).
 */
const Q = require('./jev_questions.json');
const { contentDomainIds, externalSignal } = require('../../../utils/domain_ids');
const { costUsd } = require('../provider_metrics.js');

const NAME = 'jev';
const URL = 'https://api.typesafe.ai/v1/systemone';
const PRICE_PER_MILLION_INPUT_TOKENS = 0.042;
const DEFAULT_MAX_COST_USD = 0.3;     // ceiling above the approved ~0.09-0.26 range
const REQUEST_TIMEOUT_MS = 10000;
const CHARS_PER_TOKEN = 4;            // only for the pre-call cost guard; billed tokens come from the response
const KEY_ENV = 'TYPESAFE_API_KEY';
const DOMAIN_PREFIX = 'domain_';

const domainIds = () => contentDomainIds().map(externalSignal);

/** The request body for one question (exported for tests; contains no credential). */
function buildRequest(text, model = Q.model) {
    const questions = { mode: { type: 'choice', instructions: Q.mode_question.instructions, criteria: Q.mode_question.criteria } };
    for (const d of domainIds()) {
        questions[`${DOMAIN_PREFIX}${d}`] = { type: 'noul', instructions: `${Q.domain_question.instructions}${Q.domain_question.descriptions[d]}.` };
    }
    return { model, state: text, questions };
}

/** Response → { mode: {m: p}, domains: {d: p}, model_version, input_tokens } or throws on a malformed answer. */
function parseResponse(body) {
    const a = body && body.answers;
    if (!a || !a.mode || a.mode.type !== 'choice' || !a.mode.probabilities) throw new Error('jev: malformed response (no mode answer)');
    const domains = {};
    for (const d of domainIds()) {
        const ans = a[`${DOMAIN_PREFIX}${d}`];
        if (!ans || typeof ans.noul !== 'number') throw new Error(`jev: malformed response (no answer for domain ${d})`);
        domains[d] = ans.noul;
    }
    const tokens = body.usage && body.usage.input_tokens;
    if (!Number.isFinite(tokens)) throw new Error('jev: response has no usage.input_tokens');
    return { mode: a.mode.probabilities, domains, model_version: body.model || null, input_tokens: tokens };
}

/** Throws unless every paid-run condition holds. Reads only whether the key is present, never its value. */
function guard(opts = {}, env = process.env) {
    if (!opts.allowPaid) throw new Error('jev provider is PAID: pass --allow-paid (owner approval with cost required first)');
    if (!env[KEY_ENV]) throw new Error(`jev provider needs ${KEY_ENV} in the environment (never set by this tool)`);
    if (opts.delex === 'off' && !opts.allowNamesEgress) {
        throw new Error('sending names to Jev (--delex off) needs the separate --allow-names-egress approval (J3/B7)');
    }
}

async function prepare(opts = {}, env = process.env) {
    guard(opts, env);
    const doFetch = opts.fetch || globalThis.fetch;
    const model = opts.jevModel || Q.model;
    const maxCost = Number.isFinite(opts.maxCost) ? opts.maxCost : DEFAULT_MAX_COST_USD;
    let spent = 0;
    return {
        name: NAME,
        model_version: model,
        price_per_million_input_tokens: PRICE_PER_MILLION_INPUT_TOKENS,
        get spent_usd() { return spent; },
        async decide(item) {
            const text = opts.delex === 'off' ? item.q : item.text;
            const guess = costUsd(Math.ceil(JSON.stringify(buildRequest(text, model)).length / CHARS_PER_TOKEN), PRICE_PER_MILLION_INPUT_TOKENS);
            if (spent + guess > maxCost) throw new Error(`jev: cost ceiling USD ${maxCost} reached after USD ${spent.toFixed(4)}; stopping`);
            const res = await doFetch(URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env[KEY_ENV]}` },
                body: JSON.stringify(buildRequest(text, model)),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (!res.ok) throw new Error(`jev: HTTP ${res.status}`);   // never echo the body or headers
            const out = parseResponse(await res.json());
            spent += costUsd(out.input_tokens, PRICE_PER_MILLION_INPUT_TOKENS);
            return out;
        },
    };
}

/** Pre-call token estimate for the dry-run cost line (request length / 4); the real count comes from the response. */
const estimateTokens = text => Math.ceil(JSON.stringify(buildRequest(text)).length / CHARS_PER_TOKEN);

module.exports = { name: NAME, paid: true, prepare, guard, estimateTokens, price_per_million_input_tokens: PRICE_PER_MILLION_INPUT_TOKENS, buildRequest, parseResponse, PRICE_PER_MILLION_INPUT_TOKENS, DEFAULT_MAX_COST_USD };
