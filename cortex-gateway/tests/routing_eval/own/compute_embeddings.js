'use strict';
/**
 * Computes the embeddings the own classifier (system_one_own.js) needs. PAID (OpenAI embeddings), owner approval first.
 * Default is a DRY RUN: counts texts, estimates tokens and cost, calls nothing. It embeds only DELEXICALISED text
 * (label drafts are already delexicalised; evaluation questions go through utils/delexicalise.js first), so no name
 * leaves our systems.
 *
 *   node tests/routing_eval/own/compute_embeddings.js                      # dry run: counts + cost
 *   OPENAI_API_KEY=... node tests/routing_eval/own/compute_embeddings.js --allow-paid [--out file]
 *
 * Texts: label drafts ('{kind}' expanded into each typed form, as the drafts' _comment says) + every evaluation set
 * question (routing_eval_set, heldout round 2 routing, round-3 draft) delexicalised. Writes own/embeddings.json
 * {model, dim, vectors}. The key is read from the environment only to build the Authorization header.
 */
const fs = require('fs');
const path = require('path');
const { delexItems } = require('../delex_items.js');
const { contentDomainIds, externalSignal } = require('../../../utils/domain_ids');

const MODEL = 'text-embedding-3-small';
const PRICE_PER_MILLION_TOKENS = 0.02;
const URL = 'https://api.openai.com/v1/embeddings';
const BATCH = 128;
const CHARS_PER_TOKEN = 4;
const KIND = '{kind}';
const OUT_DEFAULT = path.join(__dirname, 'embeddings.json');
const EVAL_DIR = path.join(__dirname, '..');
const readJson = f => JSON.parse(fs.readFileSync(path.join(EVAL_DIR, f), 'utf8'));

/** '{kind}' → '{kind:<domain>}' for each content domain (all occurrences replaced alike). */
function expandKinds(q) {
    if (!q.includes(KIND)) return [q];
    return contentDomainIds().map(externalSignal).map(d => q.split(KIND).join(`{kind:${d}}`));
}

function collectTexts() {
    const texts = new Set();
    for (const c of readJson('system_one_label_drafts.json').cases) expandKinds(c.q).forEach(t => texts.add(t));
    const items = [...readJson('routing_eval_set.json').cases, ...(readJson('heldout_round2_set.json').routing || [])];
    if (fs.existsSync(path.join(EVAL_DIR, 'heldout_round3_draft.json'))) items.push(...readJson('heldout_round3_draft.json').cases);
    for (const it of delexItems(items.filter(i => i.q))) texts.add(it.text);
    return [...texts];
}

async function embed(texts, key, doFetch) {
    const vectors = {};
    for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const res = await doFetch(URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
            body: JSON.stringify({ model: MODEL, input: batch }),
        });
        if (!res.ok) throw new Error(`embeddings: HTTP ${res.status}`);
        const body = await res.json();
        body.data.forEach((d, j) => { vectors[batch[j]] = d.embedding; });
    }
    return vectors;
}

async function main(argv = process.argv.slice(2), env = process.env) {
    const texts = collectTexts();
    const tokens = texts.reduce((a, t) => a + Math.ceil(t.length / CHARS_PER_TOKEN), 0);
    console.log(`${texts.length} texts, ~${tokens} tokens, ~USD ${(tokens * PRICE_PER_MILLION_TOKENS / 1e6).toFixed(6)} on ${MODEL}`);
    if (!argv.includes('--allow-paid')) { console.log('dry run (no call made). Add --allow-paid with OPENAI_API_KEY set to run.'); return; }
    if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not set in the environment');
    const vectors = await embed(texts, env.OPENAI_API_KEY, globalThis.fetch);
    const dim = Object.values(vectors)[0].length;
    const out = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : OUT_DEFAULT;
    fs.writeFileSync(out, JSON.stringify({ model: MODEL, dim, vectors }));
    console.log(`wrote ${Object.keys(vectors).length} vectors (dim ${dim}) to ${out}`);
}

module.exports = { expandKinds, collectTexts, embed, MODEL, PRICE_PER_MILLION_TOKENS };

if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
