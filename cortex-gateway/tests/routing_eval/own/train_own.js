'use strict';
/**
 * Trains the own classifier from the label drafts and their precomputed embeddings. Free and offline.
 *   node tests/routing_eval/own/train_own.js [--embeddings own/embeddings.json] [--out own/own_model.json]
 * Trains ONLY on system_one_label_drafts.json (never a held-out set, design §7.2).
 */
const fs = require('fs');
const path = require('path');
const { train, predict, loadEmbeddings } = require('./system_one_own.js');
const { expandKinds } = require('./compute_embeddings.js');

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const embPath = arg('--embeddings', path.join(__dirname, 'embeddings.json'));
const outPath = arg('--out', path.join(__dirname, 'own_model.json'));

const drafts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'system_one_label_drafts.json'), 'utf8'));
const emb = loadEmbeddings(JSON.parse(fs.readFileSync(embPath, 'utf8')));
const examples = [];
for (const c of drafts.cases) for (const q of expandKinds(c.q)) {
    const x = emb.get(q);
    if (!x) throw new Error(`no embedding for ${JSON.stringify(q)}: run compute_embeddings.js`);
    examples.push({ x, y: c.mode });
}
const model = train(examples, drafts.modes);
model.embedding_model = emb.model;
const hit = examples.filter(e => { const p = predict(model, e.x).mode; return Object.keys(p).sort((a, b) => p[b] - p[a])[0] === e.y; }).length;
fs.writeFileSync(outPath, JSON.stringify(model));
console.log(`trained on ${examples.length} examples (${model.validation} held back for temperature ${model.temperature}); training accuracy ${(100 * hit / examples.length).toFixed(1)}%; wrote ${outPath}`);
