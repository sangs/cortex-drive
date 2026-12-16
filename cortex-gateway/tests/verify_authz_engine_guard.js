'use strict';
/**
 * Guard: no direct Permify/SpiceDB access outside utils/authz_engine (design section 5). Same rules file as the Python guard
 * (config/authz_guard.json: banned patterns + allow-list with reasons; a stale allow entry fails). Run: node tests/verify_authz_engine_guard.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..', '..');
const g = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'authz_guard.json'), 'utf8'));
const banned = g.banned.map((p) => new RegExp(p));
const offenders = [];
const seen = new Set();

function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    const rel = path.relative(REPO, abs);
    if (ent.isDirectory()) {
      if (g.skip_dirs.includes(ent.name) || g.adapter_dirs.includes(rel)) continue;
      walk(abs);
    } else if (g.extensions.some((e) => ent.name.endsWith(e))) {
      if (g.allow[rel]) { seen.add(rel); continue; }
      const text = fs.readFileSync(abs, 'utf8');
      for (const re of banned) if (re.test(text)) offenders.push(`${rel}: ${re.source}`);
    }
  }
}
for (const top of g.roots) if (fs.existsSync(path.join(REPO, top))) walk(path.join(REPO, top));
assert.deepStrictEqual(offenders, [], `direct engine access outside authz_engine (use the adapter):\n${offenders.join('\n')}`);
const stale = Object.keys(g.allow).filter((f) => !seen.has(f));
assert.deepStrictEqual(stale, [], `stale allow-list entries: ${stale.join(', ')}`);
// The adapter files are where the legacy backend may live; nothing else may require it.
const idx = fs.readFileSync(path.join(__dirname, '..', 'utils', 'authz_engine', 'index.js'), 'utf8');
assert.ok(/require\('\.\/permify'\)/.test(idx), 'the adapter is the one requirer of the legacy backend');
// Every script that touches the adapter calls initFromEnv() (a real call, not a comment) before its first use of the adapter.
const si = g.script_init;
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const used = [];
for (const d of si.js_dirs) {
  for (const f of fs.readdirSync(path.join(REPO, d))) {
    if (!f.endsWith('.js')) continue;
    const rel = `${d}/${f}`;
    const code = strip(fs.readFileSync(path.join(REPO, d, f), 'utf8'));
    const m = code.match(new RegExp(`^const (\\w+) = require\\('[^']*${si.js_uses.replace(/[/.]/g, '\\$&')}'\\);`, 'm'));
    if (!m) continue;
    used.push(rel);
    if (si.exempt[rel]) continue;
    const afterRequire = code.slice(m.index + m[0].length);
    const call = afterRequire.indexOf(`${m[1]}.${si.js_call}`);
    const firstUse = afterRequire.search(new RegExp(`\\b${m[1]}\\.(?!${si.js_call.replace('(', '\\(')})\\w+`));
    assert.ok(call >= 0, `${rel} uses the adapter but never calls ${si.js_call}`);
    assert.ok(firstUse < 0 || call < firstUse, `${rel} calls the adapter before ${si.js_call}`);
  }
}
assert.ok(used.length >= si.min_js_scripts, `the scan found the known scripts (${used.length} < ${si.min_js_scripts})`);
console.log('verify_authz_engine_guard: ok');
