'use strict';
/**
 * Baseline provider: today's deterministic routing v2 (utils/routing_v2.js) with the static catalog and coverage
 * snapshot, exactly as evaluate.js --v2 runs it. Free, offline. It sees the raw question (names resolved by its own
 * lookups), not the delexicalised text. Probabilities are 1 for the chosen mode and domains: it is rules, not a model,
 * so its ECE only shows how often "certain" is wrong.
 */
const NAME = 'routing_v2';
const PRICE_PER_MILLION_INPUT_TOKENS = 0;

async function prepare() {
    const { predictV2 } = require('../evaluate.js');
    return {
        name: NAME,
        model_version: 'routing_v2',
        price_per_million_input_tokens: PRICE_PER_MILLION_INPUT_TOKENS,
        async decide(item) {
            const p = await predictV2(item.q, []);
            return { rawMode: p.mode, mode: { [p.mode]: 1 }, domains: Object.fromEntries(p.domains.map(d => [d, 1])) };
        },
    };
}

module.exports = { name: NAME, paid: false, prepare };
