'use strict';
/**
 * Option 2 provider (S1-5): embedding + calibrated logistic head (own/system_one_own.js) on PRECOMPUTED embeddings.
 * Needs two files built by the owner-approved paid step (see own/compute_embeddings.js): the embeddings of the
 * delexicalised questions and the trained model. Makes no embedding call itself: a question without a precomputed
 * vector fails loudly rather than being embedded on the fly.
 */
const fs = require('fs');
const path = require('path');
const { loadEmbeddings, createProvider } = require('../own/system_one_own.js');

const NAME = 'own';
const PRICE_PER_MILLION_EMBEDDING_TOKENS = 0.02;   // text-embedding-3-small, USD per 1M input tokens (OpenAI price list)
const DEFAULT_MODEL = path.join(__dirname, '..', 'own', 'own_model.json');
const DEFAULT_EMBEDDINGS = path.join(__dirname, '..', 'own', 'embeddings.json');

async function prepare(opts = {}) {
    const modelPath = opts.ownModel || DEFAULT_MODEL;
    const embPath = opts.ownEmbeddings || DEFAULT_EMBEDDINGS;
    for (const [what, p] of [['trained model', modelPath], ['embeddings file', embPath]]) {
        if (!fs.existsSync(p)) throw new Error(`own provider: ${what} not found at ${p}. Build it first (see own/README in system-one-jev-evaluation update).`);
    }
    const model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
    const embeddings = loadEmbeddings(JSON.parse(fs.readFileSync(embPath, 'utf8')));
    const inner = createProvider(model, embeddings);
    return {
        name: NAME,
        model_version: model.version || 'own',
        scores_domains: false,   // trained on mode labels only (D-17); domains stay with routing v2
        price_per_million_input_tokens: PRICE_PER_MILLION_EMBEDDING_TOKENS,
        async decide(item) { return inner.decide({ text: item.text }); },
    };
}

module.exports = { name: NAME, paid: false, prepare, PRICE_PER_MILLION_EMBEDDING_TOKENS };
