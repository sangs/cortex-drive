'use strict';
// Every script the maintenance job, its scheduler bodies and the refresh wrapper run must be COPYed into the gateway image
// (cortex-gateway/Dockerfile copies an explicit list; a missing one fails only at run time on Cloud Run).
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.join(__dirname, '..', '..');
const docker = fs.readFileSync(path.join(root, 'cortex-gateway', 'Dockerfile'), 'utf8');
const copied = new Set([...docker.matchAll(/cortex-gateway\/scripts\/([\w.-]+\.js)/g)].map(m => m[1]));
let n = 0;
// The maintenance job runs ONE entry (scripts/maintenance_run.js, budget spec rev 4 s.5) whose steps are DATA (config/maintenance.json); the
// deploy script and the scheduler bodies carry no `node scripts/` text. Every script the entry, the config steps, the admin passthrough and the
// refresh wrapper can run must be in the image.
const maint = JSON.parse(fs.readFileSync(path.join(root, 'cortex-gateway', 'config', 'maintenance.json'), 'utf8'));
const wrapper = fs.readFileSync(path.join(root, 'scripts', 'refresh-link-copies.sh'), 'utf8');
const needed = new Set(['scripts/maintenance_run.js', ...Object.values(maint.steps).map(s => s.script),
    ...Object.values(maint.modes).map(m => m.passthrough).filter(Boolean),
    ...[...wrapper.matchAll(/node (scripts\/[\w.-]+\.js)/g)].map(m => m[1])]);
assert(needed.size > 4, 'the maintenance config lists its scripts'); n++;
for (const rel of needed) {
    const s = rel.replace(/^scripts\//, '');
    assert(copied.has(s), `maintenance runs ${rel}: add it to the Dockerfile COPY list`); n++;
    assert(fs.existsSync(path.join(root, 'cortex-gateway', rel)), `${rel} exists`); n++;
}
const deployJob = fs.readFileSync(path.join(root, 'scripts', 'deploy-maintenance-job.sh'), 'utf8');
assert(!/node scripts\//.test(deployJob), 'deploy-maintenance-job.sh names no script (the entry and its config do)'); n++;
// The build context must carry every script the Dockerfile copies: build-deploy-gateway.sh copies the whole folder.
const build = fs.readFileSync(path.join(root, 'scripts', 'build-deploy-gateway.sh'), 'utf8');
assert(/cp "\$REPO\/cortex-gateway\/scripts\/"\*\.js "\$BCTX\/cortex-gateway\/scripts\/"/.test(build),
    'build-deploy-gateway.sh copies every cortex-gateway/scripts/*.js into the build context (no second hand list)'); n++;
// D-109: both deploy scripts run the deadline order check BEFORE the build, and fail the deploy on a wrong order.
const bento = fs.readFileSync(path.join(root, 'scripts', 'build-deploy-bento.sh'), 'utf8');
for (const [name, src] of [['build-deploy-gateway.sh', build], ['build-deploy-bento.sh', bento]]) {
    const at = src.indexOf('check_link_deadline_order.js');
    assert(at > 0, `${name} runs check_link_deadline_order.js`); n++;
    assert(at < src.search(/build_image_digest "/), `${name}: the order check runs before the image is built (so before any traffic)`); n++;
    const block = src.slice(src.lastIndexOf('if ! (', at), src.indexOf('\nfi\n', at));
    assert(/exit 1/.test(block) && /SKIP_DEADLINE_ORDER_CHECK/.test(block), `${name}: a failing check aborts unless explicitly skipped`); n++;
}
assert(/--budget "\$\{BENTO_LINK_BUDGET\}"/.test(bento) && /LINK_READ_BUDGET_S/.test(bento), 'the Bento deploy passes its own budget from domain_registry.py'); n++;
assert(fs.existsSync(path.join(root, 'cortex-gateway', 'scripts', 'check_link_deadline_order.js')), 'the check script exists'); n++;
const order = require('../utils/link_deadline_order');
const script = fs.readFileSync(path.join(root, 'cortex-gateway', 'scripts', 'check_link_deadline_order.js'), 'utf8');
assert(/--budget/.test(script) && /process\.exit\(1\)/.test(script) && typeof order.deadlineOrderProblems === 'function', 'the script supports --budget and exits 1 on a problem'); n++;
// Every SKIP_ switch in the deploy scripts goes through the ONE audited helper (reason >= 15 chars, Cloud Logging entry, abort if it fails).
const helper = fs.readFileSync(path.join(root, 'scripts', 'lib', 'audited_override.sh'), 'utf8');
assert(/AUDITED_OVERRIDE_MIN_REASON=15/.test(helper) && /gcloud logging write/.test(helper) && /ABORTING/.test(helper) && /gcloud config get-value account/.test(helper), 'the helper requires a reason, audits to Cloud Logging and aborts on a failed write'); n++;
assert(!/echo[^\n]*\$\{?account/.test(helper), 'the operator account is logged, never printed'); n++;
// SKIP_SCHEDULE (deploy-maintenance-job.sh) only stops after step 2: a flow switch, not a skipped check.
const FLOW_SWITCHES = new Set(['SKIP_SCHEDULE']);
for (const f of fs.readdirSync(path.join(root, 'scripts')).filter(x => x.endsWith('.sh'))) {
    const src = fs.readFileSync(path.join(root, 'scripts', f), 'utf8');
    for (const name of new Set([...src.matchAll(/\b(SKIP_[A-Z_]+?)(?:_REASON)?\b(?::-|=|\})/g)].map(m => m[1]).filter(x => !x.endsWith('_REASON') && !FLOW_SWITCHES.has(x)))) {
        assert(!new RegExp('"\\$\\{' + name + ':-false\\}" (!=|=) "true"').test(src), `${f}: ${name} is not read directly; it goes through audited_override`); n++;
        assert(new RegExp('audited_override ' + name + ' ').test(src) && /audited_override\.sh/.test(src), `${f}: ${name} goes through audited_override`); n++;
    }
}
const alerts = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'alerts.json'), 'utf8'));
assert(alerts.policies.some(p => /cortex-deploy-override/.test(JSON.stringify(p.condition))) && /cortex-deploy-override/.test(helper), 'a log-match alert exists on the override audit log'); n++;
assert(!/BENTO_URL:-/.test(build.slice(0, build.indexOf('MCP_URL='))) || (build.match(/BENTO_URL="\$\{BENTO_URL:-/g) || []).length === 1, 'BENTO_URL is defined once in the gateway deploy'); n++;
console.log(`verify_image_scripts: ${n} checks passed`);
