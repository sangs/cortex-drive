'use strict';
// Every script the maintenance job, its scheduler bodies and the refresh wrapper run must be COPYed into the gateway image
// (cortex-gateway/Dockerfile copies an explicit list; a missing one fails only at run time on Cloud Run).
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.join(__dirname, '..', '..');
const docker = fs.readFileSync(path.join(root, 'cortex-gateway', 'Dockerfile'), 'utf8');
const copied = new Set([...docker.matchAll(/cortex-gateway\/scripts\/([\w.-]+\.js)/g)].map(m => m[1]));
let n = 0;
for (const f of ['deploy-maintenance-job.sh', 'refresh-link-copies.sh']) {
    const src = fs.readFileSync(path.join(root, 'scripts', f), 'utf8');
    const run = [...src.matchAll(/node scripts\/([\w.-]+\.js)/g)].map(m => m[1]);
    assert(run.length > 0, `${f} runs at least one script`);
    for (const s of new Set(run)) { assert(copied.has(s), `${f} runs scripts/${s}: add it to the Dockerfile COPY list`); n++; assert(fs.existsSync(path.join(root, 'cortex-gateway', 'scripts', s)), `${s} exists`); n++; }
}
// The build context must carry every script the Dockerfile copies: build-deploy-gateway.sh copies the whole folder.
const build = fs.readFileSync(path.join(root, 'scripts', 'build-deploy-gateway.sh'), 'utf8');
assert(/cp "\$REPO\/cortex-gateway\/scripts\/"\*\.js "\$BCTX\/cortex-gateway\/scripts\/"/.test(build),
    'build-deploy-gateway.sh copies every cortex-gateway/scripts/*.js into the build context (no second hand list)'); n++;
console.log(`verify_image_scripts: ${n} checks passed`);
