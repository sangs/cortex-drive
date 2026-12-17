'use strict';
/**
 * D-88: deploy scripts deploy an image DIGEST, never `:latest`. Offline: lints scripts/*.sh and exercises
 * scripts/lib/image-digest.sh with a stub gcloud on PATH (no cloud call). Run: node tests/verify_deploy_digest.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = path.join(__dirname, '..', '..', 'scripts');
const HELPER = path.join(SCRIPTS, 'lib', 'image-digest.sh');
let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

// ---- Lint: logical commands (continuations joined, comments dropped) --------------------------------------------
function logicalLines(file) {
    const out = []; let cur = '';
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
        const line = raw.trim();
        if (line.startsWith('#')) continue;
        if (line.endsWith('\\')) { cur += ' ' + line.slice(0, -1); continue; }
        out.push((cur + ' ' + line).trim()); cur = '';
    }
    return out;
}
// Secret Manager references (NAME=SECRET:latest or SECRET:latest in --set-secrets) are allowed to use :latest.
const stripSecretRefs = s => s.replace(/[A-Za-z0-9_./-]+:latest/g, m => (/^(--tag|[a-z0-9.-]+-docker\.pkg\.dev)/.test(m) ? m : 'SECRET'));
const isDeployCmd = l => /gcloud run (deploy|jobs deploy|jobs update|services update)\b/.test(l) || /--image\b/.test(l);
const deployScripts = fs.readdirSync(SCRIPTS).filter(f => f.endsWith('.sh')).map(f => path.join(SCRIPTS, f));
ok(deployScripts.length > 10, 'found scripts');

for (const file of deployScripts) {
    const lines = logicalLines(file);
    const name = path.basename(file);
    for (const l of lines.filter(isDeployCmd)) {
        const m = l.match(/--image[= ]+"?([^"\s]+)"?/);
        if (m) {
            ok(!/:latest\b/.test(m[1]), `${name}: --image must not be a :latest tag: ${m[1]}`);
            // A variable must be assigned from the helper, a digest, or a caller-supplied value; never from a :latest string.
            const v = m[1].match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)/);
            if (v) {
                for (const a of lines.filter(x => new RegExp(`^(export )?${v[1]}=`).test(x))) {
                    ok(/\$\((build_image_digest|service_image_digest) /.test(a) || !/:latest\b/.test(a), `${name}: ${v[1]} is assigned a :latest tag: ${a}`);
                }
            }
        }
        const rest = stripSecretRefs(l.replace(/--set-secrets\s+"[^"]*"/g, '').replace(/--tag\s+\S+/g, ''));
        ok(!/(image|IMAGE)[^ ]*:latest\b/.test(rest), `${name}: deploy command references :latest: ${l.slice(0, 120)}`);
    }
}
// Every build-and-deploy script resolves the digest through the shared helper.
for (const f of ['build-deploy-ui.sh', 'build-deploy-gateway.sh', 'build-deploy-bento.sh', 'build-deploy-mcp.sh', 'build-deploy-worker.sh']) {
    const txt = fs.readFileSync(path.join(SCRIPTS, f), 'utf8');
    ok(/IMAGE_REF="\$\(build_image_digest /.test(txt), `${f} uses build_image_digest`);
    ok(!/^gcloud builds submit/m.test(txt), `${f} has no bare gcloud builds submit`);
}
for (const f of ['deploy-maintenance-job.sh', 'build-deploy-finops-push.sh']) {
    ok(/image-digest\.sh/.test(fs.readFileSync(path.join(SCRIPTS, f), 'utf8')), `${f} sources the helper`);
}
// The linter itself catches a violation.
ok(isDeployCmd('gcloud run deploy x --image "${REGISTRY}/x:latest"') && /:latest\b/.test('${REGISTRY}/x:latest'), 'lint detects :latest');

// ---- Helper behaviour with a stub gcloud ------------------------------------------------------------------------
const GOOD = 'a'.repeat(64);
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'stub-gcloud-'));
fs.writeFileSync(path.join(bin, 'gcloud'), '#!/bin/bash\necho "$@" >> "$STUB_LOG"\ncase "$*" in\n  *"services describe"*) printf "%b" "$STUB_TRAFFIC";;\n  *"revisions describe"*) rev="${4}"; v="STUB_DIGEST_${rev//-/_}"; printf "%b" "${!v}";;\n  *) printf "%b" "$STUB_OUT";;\nesac\nexit "${STUB_RC:-0}"\n', { mode: 0o755 });
function run(fn, args, env) {
    const log = path.join(bin, 'log'); fs.writeFileSync(log, '');
    const r = spawnSync('bash', ['-c', `source "${HELPER}"; ${fn} "$@"`, 'x', ...args],
        { env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, STUB_LOG: log, REGION: 'r', PROJECT_ID: 'p', ...env }, encoding: 'utf8' });
    return { ...r, log: fs.readFileSync(log, 'utf8') };
}
const REPO = 'r-docker.pkg.dev/p/cortex-images/cortex-mcp';

let r = run('build_image_digest', [REPO, '--tag', `${REPO}:latest`, '.'], { STUB_OUT: `${REPO}:latest\\tsha256:${GOOD}\\n` });
eq(r.status, 0, 'success exits 0'); eq(r.stdout.trim(), `${REPO}@sha256:${GOOD}`, 'echoes digest reference');
ok(r.log.includes("results.images[0].digest"), 'reads the digest from the build result'); ok(!/describe|list-tags/.test(r.log), 'no later :latest lookup');
ok(r.stdout.split('\n').length <= 2, 'stdout carries only the reference');

for (const [label, env] of [['no output', { STUB_OUT: '' }], ['empty digest', { STUB_OUT: `${REPO}:latest\\t\\n` }],
    ['malformed digest', { STUB_OUT: `${REPO}:latest\\tsha256:abc\\n` }], ['wrong image', { STUB_OUT: `other/img:latest\\tsha256:${GOOD}\\n` }],
    ['gcloud fails', { STUB_OUT: `${REPO}:latest\\tsha256:${GOOD}\\n`, STUB_RC: '1' }]]) {
    r = run('build_image_digest', [REPO, '.'], env);
    ok(r.status !== 0, `${label}: exits non-zero`); ok(r.stdout.trim() === '', `${label}: echoes nothing`); ok(/ERROR/.test(r.stderr), `${label}: clear message`);
    ok(!/:latest\b/.test(r.stdout), `${label}: no :latest fallback`);
}
r = run('assert_digest_ref', [`${REPO}:latest`], {}); ok(r.status !== 0, 'assert_digest_ref rejects a tag');
r = run('assert_digest_ref', [`${REPO}@sha256:${GOOD}`], {}); eq(r.status, 0, 'assert_digest_ref accepts a digest');
const traffic = t => JSON.stringify({ status: { traffic: t } });
const SERVING = `${REPO}@sha256:${GOOD}`, CAND = `${REPO}@sha256:${'b'.repeat(64)}`;
const revEnv = { STUB_DIGEST_rev_old: SERVING, STUB_DIGEST_rev_new: CAND };
r = run('service_image_digest', ['cortex-mcp'], { ...revEnv, STUB_TRAFFIC: traffic([{ revisionName: 'rev-old', percent: 100 }, { revisionName: 'rev-new', percent: 0, tag: 'cand' }]) });
eq(r.status, 0, 'candidate newer than serving: ok'); eq(r.stdout.trim(), SERVING, 'serving digest chosen, not the candidate');
ok(!/latestReady/.test(r.log), 'does not use latestReadyRevision');
r = run('service_image_digest', ['cortex-mcp'], { ...revEnv, STUB_TRAFFIC: traffic([{ revisionName: 'rev-old', percent: 50 }, { revisionName: 'rev-new', percent: 50 }]) });
ok(r.status !== 0 && /ERROR/.test(r.stderr) && r.stdout.trim() === '', 'split traffic fails loudly');
r = run('service_image_digest', ['cortex-mcp'], { ...revEnv, STUB_TRAFFIC: traffic([]) }); ok(r.status !== 0 && /ERROR/.test(r.stderr), 'no traffic fails');
r = run('service_image_digest', ['cortex-mcp'], { STUB_TRAFFIC: traffic([{ revisionName: 'rev-old', percent: 100 }]) });
ok(r.status !== 0 && /ERROR/.test(r.stderr), 'serving revision with no digest fails');

fs.rmSync(bin, { recursive: true, force: true });
console.log(`verify_deploy_digest: ${passed} checks passed`);
