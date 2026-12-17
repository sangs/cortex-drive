'use strict';
/**
 * D-88/D-90: deploy scripts deploy an image DIGEST, never `:latest`; jobs that reuse a service image follow its promotions.
 * Offline: lints scripts/*.sh and exercises scripts/lib/image-digest.sh and scripts/promote.sh with a stub gcloud on PATH
 * (no cloud call). Run: node tests/verify_deploy_digest.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = path.join(__dirname, '..', '..', 'scripts');
const HELPER = path.join(SCRIPTS, 'lib', 'image-digest.sh');
const JOBS_CONF = path.join(SCRIPTS, 'config', 'cloud-run-jobs.conf');
let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

// ---- Lint: logical commands (continuations joined, comments dropped) --------------------------------------------
function logicalLines(text) {
    const out = []; let cur = '';
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (line.startsWith('#')) continue;
        if (line.endsWith('\\')) { cur += ' ' + line.slice(0, -1); continue; }
        out.push((cur + ' ' + line).trim()); cur = '';
    }
    return out;
}
const isDeployCmd = l => /gcloud run (deploy|jobs deploy|jobs update|services update)\b/.test(l) || /--image\b/.test(l);
/** Violations in one script's text. Only `--set-secrets "<NAME=SECRET:latest,...>"` (Secret Manager) and `--tag <image>` may carry :latest. */
function lint(text, name) {
    const bad = []; const lines = logicalLines(text);
    for (const l of lines.filter(isDeployCmd)) {
        const m = l.match(/--image[= ]+"?([^"\s]+)"?/);
        if (m) {
            if (/:latest\b/.test(m[1])) bad.push(`${name}: --image is a :latest tag: ${m[1]}`);
            const v = m[1].match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)/);
            if (v) for (const a of lines.filter(x => new RegExp(`^(export )?${v[1]}=`).test(x))) {
                if (!/\$\((build_image_digest|service_image_digest|assert_digest_ref) /.test(a) && /:latest\b/.test(a)) bad.push(`${name}: ${v[1]} is assigned a :latest tag: ${a}`);
            }
        }
        const rest = l.replace(/--set-secrets[= ]\s*"[^"]*"/g, '').replace(/--tag[= ]\s*\S+/g, '');
        if (/:latest\b/.test(rest)) bad.push(`${name}: deploy command references :latest: ${l.slice(0, 140)}`);
    }
    return bad;
}
const deployScripts = fs.readdirSync(SCRIPTS).filter(f => f.endsWith('.sh')).map(f => path.join(SCRIPTS, f));
ok(deployScripts.length > 10, 'found scripts');
for (const file of deployScripts) eq(lint(fs.readFileSync(file, 'utf8'), path.basename(file)), [], `${path.basename(file)} deploys by digest`);

// The linter catches real violations (fixtures run through the same function).
const FIX = {
    'env var': 'gcloud run deploy x \\\n  --set-env-vars "RUNNER_IMAGE=${REGISTRY}/cortex-mcp:latest" \\\n  --image "${IMAGE_REF}"',
    'literal image': 'gcloud run deploy x --image "${REGISTRY}/x:latest"',
    'image variable': 'IMAGE="${REGISTRY}/x:latest"\ngcloud run jobs deploy j --image "${IMAGE}"',
    'jobs update': 'gcloud run jobs update j --image us-docker.pkg.dev/p/r/x:latest',
    'secret lookalike in env': 'gcloud run deploy x --image "${IMAGE_REF}" --set-secrets "A=A:latest" --set-env-vars "X=${REGISTRY}/y:latest"',
};
for (const [k, t] of Object.entries(FIX)) ok(lint(t, k).length >= 1, `lint flags: ${k}`);
eq(lint('IMAGE_REF="$(build_image_digest "${REGISTRY}/x" --tag "${REGISTRY}/x:latest" .)"\ngcloud run deploy x \\\n --image "${IMAGE_REF}" \\\n --set-secrets "A=A:latest,\\\nB=B:latest"', 'good'), [], 'lint allows --tag and Secret Manager refs');

for (const f of ['build-deploy-ui.sh', 'build-deploy-gateway.sh', 'build-deploy-bento.sh', 'build-deploy-mcp.sh', 'build-deploy-worker.sh']) {
    const txt = fs.readFileSync(path.join(SCRIPTS, f), 'utf8');
    ok(/IMAGE_REF="\$\(build_image_digest /.test(txt), `${f} uses build_image_digest`);
    ok(!/^gcloud builds submit/m.test(txt), `${f} has no bare gcloud builds submit`);
}
for (const f of ['deploy-maintenance-job.sh', 'build-deploy-finops-push.sh', 'freeze-image-deps.sh']) {
    ok(/image-digest\.sh/.test(fs.readFileSync(path.join(SCRIPTS, f), 'utf8')), `${f} sources the helper`);
}
ok(!/:latest/.test(fs.readFileSync(path.join(SCRIPTS, 'freeze-image-deps.sh'), 'utf8').split('\n').filter(l => !l.trim().startsWith('#')).map(l => l.replace(/\s+#.*$/, '')).join('\n')), 'freeze-image-deps reads no :latest');
const toolbox = fs.readFileSync(path.join(SCRIPTS, 'deploy-toolbox-gcp.sh'), 'utf8').split('\n').filter(l => !l.trim().startsWith('#'));
ok(toolbox.findIndex(l => /TOOLBOX_IMAGE/.test(l)) < toolbox.findIndex(l => /^\s*gcloud /.test(l)), 'toolbox image validated before the first gcloud call');

// ---- cloud-run-jobs.conf: every job the deploy scripts pin is listed ---------------------------------------------
const rows = fs.readFileSync(JOBS_CONF, 'utf8').split('\n').filter(l => l.trim() && !l.trim().startsWith('#')).map(l => l.trim().split(/\s+/));
const confJobs = rows.map(r => r[0]);
const pinned = new Set();
for (const [file, re] of [['deploy-maintenance-job.sh', /^JOB=(\S+)/m], ['build-deploy-finops-push.sh', /^JOB_NAME="([^"]+)"/m],
    ['build-deploy-worker.sh', /^JOB_NAME="([^"]+)"/m], ['build-deploy-permify.sh', /^MIGRATE_JOB="([^"]+)"/m]]) {
    const m = fs.readFileSync(path.join(SCRIPTS, file), 'utf8').match(re); ok(m, `${file}: job name found`); pinned.add(m[1]);
}
pinned.add(JSON.parse(fs.readFileSync(path.join(SCRIPTS, 'eval_runner_resources.json'), 'utf8')).job);
for (const j of pinned) ok(confJobs.includes(j), `cloud-run-jobs.conf lists ${j}`);
for (const f of deployScripts) { // any script that deploys/updates a job is named in the conf
    if (/gcloud run jobs (deploy|update)\b/.test(logicalLines(fs.readFileSync(f, 'utf8')).join('\n'))) ok(rows.some(r => r[3] === path.basename(f)), `conf names ${path.basename(f)}`);
}
for (const r of rows) {
    if (r[2] !== '-') { ok(r.length >= 5 && r[3] !== '-' && r[4] !== '-', `${r[0]} follows ${r[2]}: needs script and pin var`);
        ok(fs.existsSync(path.join(SCRIPTS, r[3])), `${r[3]} exists`); ok(fs.readFileSync(path.join(SCRIPTS, r[3]), 'utf8').includes(r[4]), `${r[3]} reads ${r[4]}`); }
}

// ---- Stub gcloud (state in a temp dir) ---------------------------------------------------------------------------
const GOOD = 'a'.repeat(64), OLD = 'c'.repeat(64), NEWD = 'd'.repeat(64);
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'stub-gcloud-'));
fs.writeFileSync(path.join(bin, 'gcloud'), `#!/bin/bash
echo "$@" >> "$STUB_LOG"
case "$*" in
  "builds submit"*) [ -n "$STUB_SUBMIT_FAIL" ] && exit 1; printf "%b" "$STUB_SUBMIT_OUT";;
  "builds log"*) printf 'Step #0: line 1\\nStep #0: line 2\\nStep #0: pushing\\n'; exit "\${STUB_LOG_RC:-0}";;
  "builds describe"*) printf "%b" "$STUB_OUT";;
  "run services describe"*) printf '{"status":{"traffic":%s}}' "$(cat "$STUB_STATE")";;
  "run services update-traffic"*) case "$*" in
      *--to-tags=*=100*) echo '[{"revisionName":"rev-new","percent":100}]' > "$STUB_STATE";;
      *--to-revisions=rev-old=100*) echo '[{"revisionName":"rev-old","percent":100}]' > "$STUB_STATE";; esac;;
  "run revisions describe"*) v="STUB_DIGEST_\${4//-/_}"; printf "%b" "\${!v}";;
  "run jobs describe"*) printf '{"spec":{"template":{"spec":{"template":{"spec":{"containers":[{"image":"%s"}]}}}}}}' "$STUB_JOB_IMAGE";;
esac
exit 0
`, { mode: 0o755 });
const logFile = path.join(bin, 'log'), stateFile = path.join(bin, 'state');
const baseEnv = extra => ({ PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, STUB_LOG: logFile, STUB_STATE: stateFile, REGION: 'r', PROJECT_ID: 'p', REGISTRY: 'reg', ...extra });
function run(fn, args, env, state) {
    fs.writeFileSync(logFile, ''); fs.writeFileSync(stateFile, state || '[]');
    const r = spawnSync('bash', ['-c', `source "${HELPER}"; ${fn} "$@"`, 'x', ...args], { env: baseEnv(env), encoding: 'utf8' });
    return { ...r, log: fs.readFileSync(logFile, 'utf8') };
}
const REPO = 'r-docker.pkg.dev/p/cortex-images/cortex-mcp';
const buildOut = (status, name, digest) => `${status}\\t${name}\\t${digest}\\thttps://logs/b1\\n`;

// build_image_digest: the build log goes to stderr, stdout carries only the reference.
let r = run('build_image_digest', [REPO, '--tag', `${REPO}:latest`, '.'], { STUB_SUBMIT_OUT: 'b1\\n', STUB_OUT: buildOut('SUCCESS', `${REPO}:latest`, `sha256:${GOOD}`) });
eq(r.status, 0, 'success exits 0'); eq(r.stdout.trim(), `${REPO}@sha256:${GOOD}`, 'stdout is only the digest reference');
ok(/Step #0: pushing/.test(r.stderr), 'the build log is streamed to stderr');
ok(/builds submit .*--async/.test(r.log) && /builds log --stream b1/.test(r.log) && /builds describe b1/.test(r.log), 'async submit, stream, describe');
ok(!/list-tags|:latest.*describe/.test(r.log), 'no later :latest lookup');
r = run('build_image_digest', [REPO, '.'], { STUB_SUBMIT_OUT: 'b1\\n', STUB_OUT: buildOut('SUCCESS', `${REPO}@sha256:${GOOD}`, `sha256:${GOOD}`), STUB_LOG_RC: '1' });
eq(r.status, 0, 'a log-stream failure alone does not fail a successful build'); ok(/WARNING/.test(r.stderr), 'and is reported');

for (const [label, env] of [
    ['submit fails', { STUB_SUBMIT_FAIL: '1' }], ['no build id', { STUB_SUBMIT_OUT: '' }],
    ['build FAILURE', { STUB_SUBMIT_OUT: 'b1\\n', STUB_OUT: buildOut('FAILURE', `${REPO}:latest`, `sha256:${GOOD}`) }],
    ['no digest', { STUB_SUBMIT_OUT: 'b1\\n', STUB_OUT: buildOut('SUCCESS', `${REPO}:latest`, '') }],
    ['malformed digest', { STUB_SUBMIT_OUT: 'b1\\n', STUB_OUT: buildOut('SUCCESS', `${REPO}:latest`, 'sha256:abc') }],
    ['wrong image', { STUB_SUBMIT_OUT: 'b1\\n', STUB_OUT: buildOut('SUCCESS', 'other/img:latest', `sha256:${GOOD}`) }]]) {
    r = run('build_image_digest', [REPO, '.'], env);
    ok(r.status !== 0, `${label}: exits non-zero`); ok(r.stdout.trim() === '', `${label}: echoes nothing`); ok(/ERROR/.test(r.stderr), `${label}: clear message`);
}
ok(/https:\/\/logs\/b1/.test(run('build_image_digest', [REPO, '.'], { STUB_SUBMIT_OUT: 'b1\\n', STUB_OUT: buildOut('FAILURE', '', '') }).stderr), 'failure prints the log URL');
r = run('assert_digest_ref', [`${REPO}:latest`], {}); ok(r.status !== 0, 'assert_digest_ref rejects a tag');
r = run('assert_digest_ref', [`${REPO}@sha256:${GOOD}`], {}); eq(r.status, 0, 'assert_digest_ref accepts a digest');

// service_image_digest: the serving revision, not a newer candidate.
const traffic = t => JSON.stringify(t);
const SERVING = `${REPO}@sha256:${GOOD}`, CAND = `${REPO}@sha256:${'b'.repeat(64)}`;
const revEnv = { STUB_DIGEST_rev_old: SERVING, STUB_DIGEST_rev_new: CAND };
r = run('service_image_digest', ['cortex-mcp'], revEnv, traffic([{ revisionName: 'rev-old', percent: 100 }, { revisionName: 'rev-new', percent: 0, tag: 'cand' }]));
eq(r.status, 0, 'candidate newer than serving: ok'); eq(r.stdout.trim(), SERVING, 'serving digest chosen, not the candidate');
r = run('service_image_digest', ['cortex-mcp'], revEnv, traffic([{ revisionName: 'rev-old', percent: 50 }, { revisionName: 'rev-new', percent: 50 }]));
ok(r.status !== 0 && /ERROR/.test(r.stderr) && r.stdout.trim() === '', 'split traffic fails loudly');
r = run('service_image_digest', ['cortex-mcp'], revEnv, traffic([])); ok(r.status !== 0 && /ERROR/.test(r.stderr), 'no traffic fails');
r = run('service_image_digest', ['cortex-mcp'], {}, traffic([{ revisionName: 'rev-old', percent: 100 }])); ok(r.status !== 0 && /ERROR/.test(r.stderr), 'serving revision with no digest fails');
fs.writeFileSync(logFile, ''); fs.writeFileSync(stateFile, '[]');
const nojq = path.join(bin, 'nojq'); fs.mkdirSync(nojq);
for (const t of ['dirname', 'grep']) fs.symlinkSync(`/usr/bin/${t}`, path.join(nojq, t)); // everything the helper needs except jq
fs.symlinkSync(path.join(bin, 'gcloud'), path.join(nojq, 'gcloud'));
r = spawnSync('/bin/bash', ['-c', `source "${HELPER}"; service_image_digest cortex-mcp`], { env: { PATH: nojq, STUB_LOG: logFile, STUB_STATE: stateFile, REGION: 'r', PROJECT_ID: 'p' }, encoding: 'utf8' });
ok(r.status !== 0 && /jq is required/.test(r.stderr), 'a missing jq has its own clear error');
r = run('job_image_digest', ['cortex-ingest-worker'], { STUB_JOB_IMAGE: `${REPO}@sha256:${GOOD}` }); eq(r.stdout.trim(), `${REPO}@sha256:${GOOD}`, 'job_image_digest reads the pinned job image');
r = run('job_image_digest', ['cortex-ingest-worker'], { STUB_JOB_IMAGE: `${REPO}:latest` }); ok(r.status !== 0, 'job_image_digest rejects a tag');

// ---- promote.sh redeploys the jobs that follow the service (D-90) ------------------------------------------------
const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-scripts-'));
const calls = path.join(fake, 'calls');
fs.writeFileSync(path.join(fake, 'job-ok.sh'), `#!/bin/bash\necho "ok $* GATEWAY_IMAGE=$GATEWAY_IMAGE" >> "${calls}"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(fake, 'job-bad.sh'), `#!/bin/bash\necho "bad $* FINOPS_IMAGE=$FINOPS_IMAGE" >> "${calls}"\nexit 3\n`, { mode: 0o755 });
const conf = path.join(fake, 'jobs.conf');
fs.writeFileSync(conf, '# fixture\ncortex-maintenance cortex-gateway cortex-gateway job-ok.sh GATEWAY_IMAGE --image-only\ncortex-finops-push cortex-mcp cortex-mcp job-bad.sh FINOPS_IMAGE\nother cortex-ui - job-ok.sh GATEWAY_IMAGE\n');
function promote(args, state, extra) {
    fs.writeFileSync(logFile, ''); fs.writeFileSync(stateFile, state); fs.writeFileSync(calls, '');
    const res = spawnSync('bash', [path.join(SCRIPTS, 'promote.sh'), ...args], { encoding: 'utf8',
        env: baseEnv({ CLOUD_RUN_JOBS_FILE: conf, PROMOTE_SCRIPTS_DIR: fake, STUB_DIGEST_rev_old: `x@sha256:${OLD}`, STUB_DIGEST_rev_new: `x@sha256:${NEWD}`, ...extra }) });
    return { ...res, log: fs.readFileSync(logFile, 'utf8'), calls: fs.readFileSync(calls, 'utf8') };
}
const OLD_SERVING = '[{"revisionName":"rev-old","percent":100}]';
r = promote(['cortex-gateway', 'cand1'], OLD_SERVING);
eq(r.status, 0, 'promote: ok'); ok(r.calls.includes(`ok --image-only GATEWAY_IMAGE=reg/cortex-gateway@sha256:${NEWD}`), 'promote: the job is redeployed at the promoted digest');
ok(!/FINOPS/.test(r.calls) && !/other/.test(r.calls), 'promote: only jobs following this service');
r = promote(['cortex-mcp', 'cand1'], OLD_SERVING);
ok(r.status !== 0 && /FAILED: job redeploy failed for: cortex-finops-push/.test(r.stderr), 'promote: a failed job redeploy exits non-zero');
ok(r.calls.includes(`FINOPS_IMAGE=reg/cortex-mcp@sha256:${NEWD}`), 'promote: failing job got the promoted digest');
r = promote(['cortex-gateway', '--rollback', 'rev-old'], '[{"revisionName":"rev-new","percent":100}]');
eq(r.status, 0, 'rollback: ok'); ok(/--to-revisions=rev-old=100/.test(r.log), 'rollback: traffic goes to the revision');
ok(r.calls.includes(`GATEWAY_IMAGE=reg/cortex-gateway@sha256:${OLD}`), 'rollback: the job is redeployed at the rollback digest');
r = promote(['cortex-gateway', 'cand1', '--check'], OLD_SERVING);
eq(r.status, 0, '--check: ok'); ok(/would redeploy job cortex-maintenance: GATEWAY_IMAGE=reg\/cortex-gateway@/.test(r.stdout), '--check prints the planned job redeploys');
ok(r.calls === '' && !/update-traffic|tags add/.test(r.log), '--check changes nothing');
r = promote(['cortex-gateway', '--tag-only'], OLD_SERVING); eq(r.calls, '', '--tag-only redeploys no job');
r = promote(['cortex-gateway', 'cand1'], OLD_SERVING, { CLOUD_RUN_JOBS_FILE: path.join(fake, 'missing.conf') });
ok(r.status !== 0 && /cannot read/.test(r.stderr), 'promote: an unreadable jobs list fails loudly');

fs.rmSync(bin, { recursive: true, force: true }); fs.rmSync(fake, { recursive: true, force: true });
console.log(`verify_deploy_digest: ${passed} checks passed`);
