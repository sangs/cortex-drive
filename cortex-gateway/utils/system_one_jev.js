'use strict';
/**
 * TypeSafe Jev request/response for System One — one builder, two readers (design
 * documents/architecture/jev-wiring-design-2026-12-14.md §2): the production provider below and the offline evaluation
 * adapter (tests/routing_eval/providers/jev.js). The request carries ONLY the model name, the delexicalised question
 * (`state`) and the fixed mode/domain questions from config/system_one_jev.json (B7). No user/tenant ids, roles,
 * history or graph data. The key is read only for the Authorization header and never logged (B1, B2, B9).
 */
const Q = require('../config/system_one_jev.json');
const { contentDomainIds, externalSignal } = require('./domain_ids');

const URL = 'https://api.typesafe.ai/v1/systemone';
const PRICE_PER_MILLION_INPUT_TOKENS = 0.042;   // docs.typesafe.ai/models.md; output free
const KEY_ENV = 'TYPESAFE_API_KEY';
const DOMAIN_PREFIX = 'domain_';
const CHARS_PER_TOKEN = 4;                      // pre-call estimate only; billed tokens come from the response

const domainIds = () => contentDomainIds().map(externalSignal);

/** The request body for one question (contains no credential). */
function buildRequest(text, model = Q.model) {
    const questions = { mode: { type: 'choice', instructions: Q.mode_question.instructions, criteria: Q.mode_question.criteria } };
    for (const d of domainIds()) {
        questions[`${DOMAIN_PREFIX}${d}`] = { type: 'noul', instructions: `${Q.domain_question.instructions}${Q.domain_question.descriptions[d]}.` };
    }
    return { model, state: String(text), questions };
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

const estimateTokens = (text, model) => Math.ceil(JSON.stringify(buildRequest(text, model)).length / CHARS_PER_TOKEN);

/** One HTTPS call. `signal` aborts the request (B8: the deadline cancels the socket, not just the wait). */
async function callJev(text, { key, model = Q.model, fetch: doFetch = globalThis.fetch, signal } = {}) {
    if (!key) throw new Error(`jev: ${KEY_ENV} missing`);
    const res = await doFetch(URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify(buildRequest(text, model)),
        signal,
    });
    if (!res.ok) throw Object.assign(new Error(`jev: HTTP ${res.status}`), { status: res.status });   // never echo body/headers
    return parseResponse(await res.json());
}

module.exports = { URL, PRICE_PER_MILLION_INPUT_TOKENS, KEY_ENV, QUESTIONS: Q, buildRequest, parseResponse, estimateTokens, callJev };
