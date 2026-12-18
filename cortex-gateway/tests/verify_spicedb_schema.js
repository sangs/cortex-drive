'use strict';
// The SpiceDB schema job's logic against a STUB client (no network, no cloud): dry run writes nothing, apply writes once and verifies by re-reading,
// "no schema yet" is an empty store, any other read error aborts, the hash of the Git text is checked, one log line per run.
const assert = require('assert');
const { lineDiff, normalize, sha256, readLive, syncSchema } = require('../utils/authz_engine/schema_sync');
const { main, parseJobEnv } = require('../scripts/spicedb_schema');
const { serverlessAuthInterceptor } = require('../utils/authz_engine/id_token');
const cfg = require('../config/spicedb_schema_job.json');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

const GIT = 'definition user {}\n\ndefinition org {\n  relation member: user\n}\n';
const fake = (live, { failRead = null, noWrite = false } = {}) => {
  const calls = { read: 0, write: [] };
  return { calls, promises: {
    async readSchema() { calls.read++; if (failRead) throw failRead; if (live === null) { const e = new Error('No schema has been defined; please call WriteSchema'); e.code = 5; e.details = e.message; throw e; } return { schemaText: live }; },
    async writeSchema(r) { calls.write.push(r.schema); if (!noWrite) live = r.schema; return {}; },
  } };
};
const quiet = () => { const l = []; const f = (x) => l.push(x); f.lines = l; return f; };

(async () => {
  // diff
  ok(lineDiff(GIT, GIT + '\n\n') === '' && lineDiff('a  \nb', 'a\nb\n') === '', 'whitespace at line ends / the final newline is not a change');
  const d = lineDiff('a\nb\nc', 'a\nx\nc');
  ok(d === '  a\n- b\n+ x\n  c', `diff shape: ${JSON.stringify(d)}`);
  ok(sha256('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'sha256 of the text');

  // dry run: identical -> no change, no write
  let c = fake(GIT); let r = await syncSchema({ client: c, schemaText: GIT, out: quiet() });
  ok(!r.changed && !r.applied && c.calls.write.length === 0, 'identical: changed=no');
  // dry run: differs -> changed, still no write
  c = fake('definition user {}\n'); r = await syncSchema({ client: c, schemaText: GIT, out: quiet() });
  ok(r.changed && !r.applied && c.calls.write.length === 0, 'dry run never writes');
  // apply: differs -> one write, verified by re-read
  c = fake('definition user {}\n'); r = await syncSchema({ client: c, schemaText: GIT, apply: true, out: quiet() });
  ok(r.changed && r.applied && c.calls.write.length === 1 && c.calls.write[0] === GIT && c.calls.read === 2, 'apply writes once and re-reads');
  // apply when identical: no write
  c = fake(GIT); r = await syncSchema({ client: c, schemaText: GIT, apply: true, out: quiet() });
  ok(!r.changed && !r.applied && c.calls.write.length === 0, 'apply with nothing to change writes nothing');
  // empty store
  c = fake(null); r = await syncSchema({ client: c, schemaText: GIT, apply: true, out: quiet() });
  ok(r.changed && r.applied, 'an empty store (no schema yet) is written');
  ok((await readLive(fake(null))) === '', 'no schema yet reads as empty');
  // any other read failure aborts (never a blind overwrite)
  for (const e of [Object.assign(new Error('unavailable'), { code: 14 }), Object.assign(new Error('invalid preshared key'), { code: 16 }), Object.assign(new Error('other'), { code: 5 })]) {
    c = fake('x', { failRead: e });
    await assert.rejects(syncSchema({ client: c, schemaText: GIT, apply: true, out: quiet() }), /could not read the live schema/); n++;
    ok(c.calls.write.length === 0, 'a failed read never leads to a write');
  }
  // write that did not stick fails loudly
  await assert.rejects(syncSchema({ client: fake('old', { noWrite: true }), schemaText: GIT, apply: true, out: quiet() }), /not the one from Git/); n++;
  await assert.rejects(syncSchema({ client: fake('old'), schemaText: ' \n', out: quiet() }), /empty/); n++;

  // job entry
  const E = cfg.env, sha = sha256(GIT), commit = 'a'.repeat(40);
  const env = (extra = {}) => ({ AUTHZ_ENGINE_URL: 'h.example:443', SPICEDB_PRESHARED_KEY: 'k', [E.schema_b64]: Buffer.from(GIT).toString('base64'), [E.schema_sha256]: sha, [E.git_commit]: commit, ...extra });
  let log = quiet(); c = fake('definition user {}\n');
  await main({ env: env(), log, makeClient: () => c });
  ok(c.calls.write.length === 0, 'the default run is a dry run');
  ok(log.lines.at(-1) === `[SPICEDB-SCHEMA] mode=dry_run changed=yes commit=${commit} schema_sha256=${sha}`, `log line: ${log.lines.at(-1)}`);
  log = quiet(); await main({ env: env({ [E.apply]: '1' }), log, makeClient: () => c });
  ok(c.calls.write.length === 1 && log.lines.at(-1) === `[SPICEDB-SCHEMA] mode=apply changed=yes commit=${commit} schema_sha256=${sha}`, 'apply writes and logs once');
  log = quiet(); await main({ env: env({ [E.apply]: '1' }), log, makeClient: () => c });
  ok(c.calls.write.length === 1 && / mode=apply changed=no /.test(log.lines.at(-1)), 'a second apply changes nothing (idempotent)');
  ok(parseJobEnv(env({ [E.apply]: 'yes' })).apply === false, 'only the exact apply value applies');
  await assert.rejects(main({ env: env({ [E.schema_sha256]: 'f'.repeat(64) }), log: quiet(), makeClient: () => fake(GIT) }), /hashes to/); n++;
  await assert.rejects(main({ env: env({ [E.git_commit]: 'main' }), log: quiet(), makeClient: () => fake(GIT) }), /40-hex/); n++;
  await assert.rejects(main({ env: env({ [E.schema_b64]: '' }), log: quiet(), makeClient: () => fake(GIT) }), /is not set/); n++;
  await assert.rejects(main({ env: env({ SPICEDB_PRESHARED_KEY: '' }), log: quiet(), makeClient: () => fake(GIT) }), /SPICEDB_PRESHARED_KEY/); n++;

  // the ID-token interceptor: header set before the call starts; a token failure ends the call UNAUTHENTICATED, never an unauthenticated send
  const grpc = { status: { UNAUTHENTICATED: 16 }, Metadata: class { constructor() { this.m = {}; } set(k, v) { this.m[k] = v; } },
    InterceptingCall: class { constructor(inner, req) { this.inner = inner; this.req = req; } } };
  const started = (getToken) => new Promise((res) => {
    const call = serverlessAuthInterceptor(getToken, grpc)({}, () => ({}));
    const md = new grpc.Metadata();
    call.req.start(md, { onReceiveStatus: (s) => res({ status: s, md }) }, (m, l) => res({ next: true, md: m }));
  });
  let s = await started(async () => 'tok');
  ok(s.next && s.md.m['x-serverless-authorization'] === 'Bearer tok', 'ID token goes in X-Serverless-Authorization');
  s = await started(async () => { throw new Error('no metadata server'); });
  ok(!s.next && s.status.code === 16 && /no metadata server/.test(s.status.details), 'a token failure ends the call loudly');
  console.log(`verify_spicedb_schema: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
