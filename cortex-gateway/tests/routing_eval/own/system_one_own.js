'use strict';
/**
 * Option 2 classifier (design documents/architecture/system-one-routing-design-2026-11-30.md §4, task S1-5):
 * a softmax-regression head on PRECOMPUTED sentence embeddings of the delexicalised question, with temperature
 * scaling for calibration. Pure JS, no dependencies, no network, no embedding call: vectors come from a file made by
 * own/compute_embeddings.js (paid step, owner approval). Built, NOT wired (D-13).
 *
 *   train(examples, modes, opts) → model        examples: [{ x: number[], y: mode }]
 *   predict(model, x)            → { mode: {m: p}, domains: {} }
 *   createProvider(model, embeddings) → { decide({text}) }   same output shape as System One providers
 *
 * Domains are not predicted: the label drafts carry mode labels only (decision D-17). The comparison harness scores
 * the own provider on mode and marks domains as not scored; routing v2 keeps resolving domains from names.
 * Trained only on the label drafts (never on held-out sets, design §7.2): the caller passes the examples.
 */
const DEFAULTS = Object.freeze({ epochs: 400, lr: 0.5, l2: 0.01, val_every: 5, temperatures: [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6] });

const dot = (w, x) => { let s = 0; for (let i = 0; i < x.length; i++) s += w[i] * x[i]; return s; };

function softmax(z) {
    const m = Math.max(...z);
    const e = z.map(v => Math.exp(v - m));
    const s = e.reduce((a, b) => a + b, 0);
    return e.map(v => v / s);
}

const logits = (model, x) => model.W.map((w, k) => dot(w, x) + model.b[k]);

/** Embeddings file {model, dim, vectors: {text: number[]}} → Map(text → vector), validated. */
function loadEmbeddings(file) {
    if (!file || !file.vectors || !Number.isInteger(file.dim)) throw new Error('embeddings file: expected { model, dim, vectors }');
    const map = new Map();
    for (const [text, v] of Object.entries(file.vectors)) {
        if (!Array.isArray(v) || v.length !== file.dim || v.some(n => !Number.isFinite(n))) throw new Error(`embeddings file: bad vector for ${JSON.stringify(text)}`);
        map.set(text, v);
    }
    map.model = file.model;
    map.dim = file.dim;
    return map;
}

/** Full-batch gradient descent on class-weighted cross-entropy + L2 (classes are very uneven: 10 vs 60). */
function fit(examples, modes, dim, o) {
    const K = modes.length;
    const idx = Object.fromEntries(modes.map((m, i) => [m, i]));
    const counts = new Array(K).fill(0);
    for (const e of examples) counts[idx[e.y]]++;
    if (counts.some(c => c === 0)) throw new Error(`train: no examples for mode(s) ${modes.filter((m, i) => !counts[i]).join(', ')}`);
    const cw = counts.map(c => examples.length / (K * c));
    const W = Array.from({ length: K }, () => new Array(dim).fill(0));
    const b = new Array(K).fill(0);
    for (let ep = 0; ep < o.epochs; ep++) {
        const gW = Array.from({ length: K }, () => new Array(dim).fill(0));
        const gb = new Array(K).fill(0);
        let wsum = 0;
        for (const e of examples) {
            const k = idx[e.y];
            const p = softmax(W.map((w, j) => dot(w, e.x) + b[j]));
            const weight = cw[k];
            wsum += weight;
            for (let j = 0; j < K; j++) {
                const err = (p[j] - (j === k ? 1 : 0)) * weight;
                gb[j] += err;
                for (let d = 0; d < dim; d++) gW[j][d] += err * e.x[d];
            }
        }
        for (let j = 0; j < K; j++) {
            b[j] -= o.lr * gb[j] / wsum;
            for (let d = 0; d < dim; d++) W[j][d] -= o.lr * (gW[j][d] / wsum + o.l2 * W[j][d]);
        }
    }
    return { W, b };
}

/** Temperature minimising the negative log-likelihood on held-back examples (calibration, one parameter). */
function fitTemperature(model, val, modes, temps) {
    if (!val.length) return 1;
    let best = 1, bestNll = Infinity;
    for (const t of temps) {
        let nll = 0;
        for (const e of val) {
            const p = softmax(logits(model, e.x).map(v => v / t));
            nll -= Math.log(Math.max(1e-12, p[modes.indexOf(e.y)]));
        }
        if (nll < bestNll) { bestNll = nll; best = t; }
    }
    return best;
}

function train(examples, modes, opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    if (!examples.length) throw new Error('train: no examples');
    const dim = examples[0].x.length;
    if (examples.some(e => e.x.length !== dim)) throw new Error('train: vectors differ in length');
    // Deterministic split: every val_every-th example per class is held back for the temperature only.
    const seen = {};
    const fitSet = [], valSet = [];
    for (const e of examples) {
        seen[e.y] = (seen[e.y] || 0) + 1;
        (seen[e.y] % o.val_every === 0 ? valSet : fitSet).push(e);
    }
    const { W, b } = fit(fitSet, modes, dim, o);
    const model = { version: `own-softmax-${examples.length}`, modes: [...modes], dim, W, b, temperature: 1, trained_on: examples.length, validation: valSet.length };
    model.temperature = fitTemperature(model, valSet, modes, o.temperatures);
    return model;
}

function predict(model, x) {
    if (x.length !== model.dim) throw new Error(`predict: vector has ${x.length} values, model expects ${model.dim}`);
    const p = softmax(logits(model, x).map(v => v / model.temperature));
    return { mode: Object.fromEntries(model.modes.map((m, i) => [m, p[i]])), domains: {} };
}

/** A System One provider over precomputed embeddings; a text without a vector fails loudly (never embedded here). */
function createProvider(model, embeddings) {
    return {
        async decide({ text }) {
            const v = embeddings.get(text);
            if (!v) throw new Error(`own: no precomputed embedding for ${JSON.stringify(text)} (run compute_embeddings.js)`);
            return { ...predict(model, v), model_version: model.version };
        },
    };
}

module.exports = { train, predict, loadEmbeddings, createProvider, softmax, DEFAULTS };
