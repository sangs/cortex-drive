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
const { costUsd } = require('../provider_metrics.js');
// Request/response shared with production (utils/system_one_jev.js): one builder, two readers.
const J = require('../../../utils/system_one_jev');
const { buildRequest, parseResponse, PRICE_PER_MILLION_INPUT_TOKENS, KEY_ENV } = J;
const Q = J.QUESTIONS;

const NAME = 'jev';
const DEFAULT_MAX_COST_USD = 0.3;     // ceiling above the approved ~0.09-0.26 range
const REQUEST_TIMEOUT_MS = 10000;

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
            const guess = costUsd(J.estimateTokens(text, model), PRICE_PER_MILLION_INPUT_TOKENS);
            if (spent + guess > maxCost) throw new Error(`jev: cost ceiling USD ${maxCost} reached after USD ${spent.toFixed(4)}; stopping`);
            // Same request and error mapping as production (utils/system_one_jev.js callJev); never echoes body/headers.
            const out = await J.callJev(text, { key: env[KEY_ENV], model, fetch: doFetch, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
            spent += costUsd(out.input_tokens, PRICE_PER_MILLION_INPUT_TOKENS);
            return out;
        },
    };
}

/** Pre-call token estimate for the dry-run cost line (shared with production); the real count comes from the response. */
const estimateTokens = text => J.estimateTokens(text);

module.exports = { name: NAME, paid: true, prepare, guard, estimateTokens, price_per_million_input_tokens: PRICE_PER_MILLION_INPUT_TOKENS, buildRequest, parseResponse, PRICE_PER_MILLION_INPUT_TOKENS, DEFAULT_MAX_COST_USD };
