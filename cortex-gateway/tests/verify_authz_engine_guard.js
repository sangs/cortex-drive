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
console.log('verify_authz_engine_guard: ok');
