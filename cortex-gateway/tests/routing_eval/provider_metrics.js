'use strict';
/**
 * Pure metrics for the System One provider comparison (design documents/architecture/system-one-routing-design-
 * 2026-11-30.md §7, task S1-6). No I/O. Used by provider_compare.js and tests/verify_provider_compare.js.
 */

const ECE_BINS = 10;

/** Nearest-rank percentile of a numeric list (p within 0..100); null for an empty list. */
function percentile(values, p) {
    if (!values.length) return null;
    const s = [...values].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Per-mode precision, recall and exact-route rate from rows {want, got, exact}. */
function perMode(rows, modes) {
    const out = {};
    for (const m of modes) {
        const tp = rows.filter(r => r.want === m && r.got === m).length;
        const fp = rows.filter(r => r.want !== m && r.got === m).length;
        const fn = rows.filter(r => r.want === m && r.got !== m).length;
        const wanted = rows.filter(r => r.want === m);
        out[m] = {
            n: wanted.length, tp, fp, fn,
            precision: tp + fp ? tp / (tp + fp) : null,
            recall: tp + fn ? tp / (tp + fn) : null,
            exact: wanted.length ? wanted.filter(r => r.exact).length / wanted.length : null,
        };
    }
    return out;
}

/** Expected calibration error, equal-width bins of top-mode confidence, plus the reliability table. */
function ece(rows, bins = ECE_BINS) {
    const table = Array.from({ length: bins }, (_, i) => ({ lo: i / bins, hi: (i + 1) / bins, n: 0, conf: 0, acc: 0 }));
    for (const r of rows) {
        const b = table[Math.min(bins - 1, Math.floor(r.conf * bins))];
        b.n++; b.conf += r.conf; b.acc += r.got === r.want ? 1 : 0;
    }
    let total = 0;
    for (const b of table) {
        if (b.n) { b.conf /= b.n; b.acc /= b.n; total += (b.n / rows.length) * Math.abs(b.acc - b.conf); }
    }
    return { ece: rows.length ? total : null, table: table.filter(b => b.n) };
}

/** log of the binomial coefficient C(n, k), by summing logs (n stays in the hundreds here). */
function logChoose(n, k) {
    let s = 0;
    for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
    return s;
}

/** Exact two-sided McNemar test on the discordant pairs b (A right, B wrong) and c (A wrong, B right). */
function mcnemarExact(b, c) {
    const n = b + c;
    if (n === 0) return { b, c, n, p: 1 };
    const k = Math.min(b, c);
    let tail = 0;
    for (let i = 0; i <= k; i++) tail += Math.exp(logChoose(n, i) - n * Math.LN2);
    return { b, c, n, p: Math.min(1, 2 * tail) };
}

/** McNemar between two aligned boolean "exact" lists (same questions, same order). */
function mcnemar(aRight, bRight) {
    if (aRight.length !== bRight.length) throw new Error('McNemar needs aligned results');
    let b = 0, c = 0;
    aRight.forEach((a, i) => { if (a && !bRight[i]) b++; else if (!a && bRight[i]) c++; });
    return mcnemarExact(b, c);
}

/** Dollars for a number of input tokens at a price per million. */
const costUsd = (tokens, pricePerMillion) => (tokens * pricePerMillion) / 1e6;

/** Modes whose domains are not scored (one list, every evaluator; R4-Q1 / D-58 adds clarify: answered by asking). */
const UNSCORED_DOMAIN_MODES = Object.freeze(['discovery', 'out_of_scope', 'clarify', 'small_talk', 'overview']);

module.exports = { UNSCORED_DOMAIN_MODES, percentile, perMode, ece, mcnemar, mcnemarExact, costUsd, ECE_BINS };
