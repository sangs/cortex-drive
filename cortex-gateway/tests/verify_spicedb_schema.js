'use strict';
// The SpiceDB schema job's logic against a STUB client (no network, no cloud): dry run writes nothing, apply writes once and verifies by re-reading,
// "no schema yet" is an empty store, any other read error aborts, the hash of the Git text is checked, one log line per run.
const assert = require('assert');
const { sha256, hasLiveSchema, semanticDiff, syncSchema } = require('../utils/authz_engine/schema_sync');
const { main, parseJobEnv } = require('../scripts/spicedb_schema');
const { serverlessAuthInterceptor, idTokenProvider } = require('../utils/authz_engine/id_token');
const cfg = require('../config/spicedb_schema_job.json');
const fs = require('fs'), path = require('path');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

const GIT = 'definition user {}\n\ndefinition org {\n  relation member: user\n}\n';
// A stub of the SpiceDB client. `live` is the stored schema as the engine would hold it; `differs(text)` stands for SpiceDB's own semantic
// DiffSchema (the real one is exercised by tests/integration/verify_spicedb_schema_live.js). Responses have the real shape (captured 2026-12-18, v1.57.1).
const CANONICAL = fs.readFileSync(path.join(__dirname, 'fixtures', 'spicedb_canonical_schema.txt'), 'utf8');   // a REAL ReadSchema answer
const fake = (live, { failRead = null, noWrite = false, differs = (text, cur) => text !== cur } = {}) => {
  const calls = { read: 0, diff: 0, write: [] };
  return { calls, promises: {
    async readSchema() { calls.read++; if (failRead) throw failRead; if (live === null) { const e = new Error('No schema has been defined; please call WriteSchema'); e.code = 5; e.details = e.message; throw e; } return { schemaText: live }; },
    async diffSchema(r) { calls.diff++; return { diffs: differs(r.comparisonSchema, live) ? [{ diff: { oneofKind: 'permissionExprChanged', permissionExprChanged: { name: 'view', parentDefinitionName: 'node', comment: '' } } }] : [] }; },
    async writeSchema(r) { calls.write.push(r.schema); if (!noWrite) live = r.schema; return {}; },
  } };
};
const quiet = () => { const l = []; const f = (x) => l.push(x); f.lines = l; return f; };

(async () => {
  ok(sha256('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'sha256 of the text');
  // THE finding: the engine's canonical text differs from the Git text (reordered, comments moved, header dropped) although nothing changed.
  const gitFile = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'spicedb', 'authorization_schema.zed'), 'utf8');
  ok(CANONICAL !== gitFile && CANONICAL.indexOf('definition group') < CANONICAL.indexOf('definition user') && !CANONICAL.includes('CortexDrive authorization schema'), 'the real canonical text is not the Git text');
  let c = fake(CANONICAL, { differs: () => false });   // SpiceDB's semantic diff says: identical
  let r = await syncSchema({ client: c, schemaText: gitFile, apply: true, out: quiet() });
  ok(!r.changed && !r.applied && c.calls.write.length === 0 && c.calls.diff === 1, 'canonical text vs Git file: changed=no, nothing written (a text compare would write every time)');

  // dry run: differs -> changed, names the difference, still no write
  c = fake(CANONICAL); let o = quiet(); r = await syncSchema({ client: c, schemaText: gitFile, out: o });
  ok(r.changed && !r.applied && c.calls.write.length === 0 && /permissionExprChanged node\.view/.test(r.diff), 'dry run never writes and names the difference');
  // apply: one write, then verified by a second semantic diff (the fake becomes equal once written)
  c = fake('definition user {}\n', { differs: (t, cur) => t !== cur }); r = await syncSchema({ client: c, schemaText: GIT, apply: true, out: quiet() });
  ok(r.changed && r.applied && c.calls.write.length === 1 && c.calls.write[0] === GIT && c.calls.diff === 2, 'apply writes once and diffs again');
  // a write that did not stick fails loudly
  await assert.rejects(syncSchema({ client: fake('old', { noWrite: true }), schemaText: GIT, apply: true, out: quiet() }), /still differs/); n++;
  // empty store: no DiffSchema (it needs a schema), whole schema written
  c = fake(null, { differs: (t, cur) => t !== cur }); r = await syncSchema({ client: c, schemaText: GIT, apply: true, out: quiet() });
  ok(r.changed && r.applied && c.calls.diff === 1 && c.calls.write.length === 1, 'an empty store (no schema yet) is written');
  ok(!(await hasLiveSchema(fake(null))), 'no schema yet is not an error');
  // any other read failure aborts (never a blind overwrite)
  for (const e of [Object.assign(new Error('unavailable'), { code: 14 }), Object.assign(new Error('invalid preshared key'), { code: 16 }), Object.assign(new Error('other'), { code: 5 })]) {
    c = fake('x', { failRead: e });
    await assert.rejects(syncSchema({ client: c, schemaText: GIT, apply: true, out: quiet() }), /could not read the live schema/); n++;
    ok(c.calls.write.length === 0, 'a failed read never leads to a write');
  }
  await assert.rejects(syncSchema({ client: fake('old'), schemaText: ' \n', out: quiet() }), /empty/); n++;
  ok((await semanticDiff({ promises: { diffSchema: async () => ({ diffs: [{ diff: { oneofKind: 'definitionAdded', definitionAdded: { name: 'team' } } }] }) } }, GIT)).join() === 'definitionAdded team', 'definition-level diff line');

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
  await assert.rejects(async () => parseJobEnv(env({ [E.schema_b64]: Buffer.from('x'.repeat(cfg.max_schema_bytes + 1)).toString('base64'), [E.schema_sha256]: sha256('x'.repeat(cfg.max_schema_bytes + 1)) })), /over the limit/); n++;

  // the token provider: one client, one fetch for many calls; a refreshed token is picked up (the library client refreshes before expiry)
  let built = 0, headerCalls = 0, tok = 't1';
  class FakeAuth { async getIdTokenClient(aud) { built++; ok(aud === 'https://svc', 'audience'); return { async getRequestHeaders() { headerCalls++; return { Authorization: `Bearer ${tok}` }; } }; } }
  const get = idTokenProvider('https://svc', { GoogleAuth: FakeAuth });
  ok((await get()) === 't1' && (await get()) === 't1' && built === 1, 'the client is built once, not per call');
  tok = 't2'; ok((await get()) === 't2', 'a refreshed token is used (expiry handling is the client\'s)');
  const getBad = idTokenProvider('https://svc', { GoogleAuth: class { async getIdTokenClient() { return { async getRequestHeaders() { return {}; } }; } } });
  await assert.rejects(getBad(), /no Bearer token/); n++;

  console.log(`verify_spicedb_schema: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
