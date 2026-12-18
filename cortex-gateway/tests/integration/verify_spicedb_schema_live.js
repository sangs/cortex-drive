'use strict';
/**
 * Live test of the schema sync (utils/authz_engine/schema_sync.js, used by the Cloud Run job spicedb-schema) against a REAL SpiceDB.
 * Local only: scripts/spicedb/run_local_live_tests.sh starts a throwaway SpiceDB and sets AUTHZ_ENGINE_URL / SPICEDB_PRESHARED_KEY /
 * AUTHZ_ENGINE_INSECURE. Skips with a message when unset. The point: ReadSchema returns a CANONICAL text (definitions reordered, comments moved,
 * header dropped), so the comparison must be SpiceDB's own DiffSchema; a text comparison would say "changed" on every run.
 */
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { buildClient, loadV1 } = require('../../utils/authz_engine/spicedb');
const { syncSchema } = require('../../utils/authz_engine/schema_sync');

if (!process.env.AUTHZ_ENGINE_URL || !process.env.SPICEDB_PRESHARED_KEY) {
  console.log('SKIP verify_spicedb_schema_live: AUTHZ_ENGINE_URL / SPICEDB_PRESHARED_KEY not set (run scripts/spicedb/run_local_live_tests.sh)');
  process.exit(0);
}
let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const GIT = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'spicedb', 'authorization_schema.zed'), 'utf8');
const quiet = () => {};

(async () => {
  const v1 = loadV1(), client = buildClient({ v1 });
  const live = async () => (await client.promises.readSchema(v1.ReadSchemaRequest.create({}))).schemaText;
  const sync = (schemaText, apply) => syncSchema({ client, v1, schemaText, apply, out: quiet });

  let r = await sync(GIT, true);   // the first apply may write (empty store) or not (already written by write_schema.sh)
  r = await sync(GIT, false);
  ok(!r.changed, 'the live schema is the Git schema: changed=no');
  ok((await live()) !== GIT, 'the text SpiceDB returns is NOT the Git text (so a text comparison would be wrong)');
  r = await sync(GIT, true);
  ok(!r.changed && !r.applied, 'apply with nothing to change writes nothing (idempotent, repeatable)');
  r = await sync(GIT + '\n// a comment only\n', true);
  ok(!r.changed, 'a comment-only edit is no change');

  const edited = GIT.replace('relation admin: user\n}', 'relation admin: user\n    relation auditor: user\n}');
  ok(edited !== GIT, 'test schema edit applied');
  const before = await live();
  r = await sync(edited, false);
  ok(r.changed && !r.applied && /relationAdded/.test(r.diff) && (await live()) === before, 'dry run reports the new relation and writes nothing');
  r = await sync(edited, true);
  ok(r.changed && r.applied, 'apply writes the edit and verifies it');
  r = await sync(edited, false);
  ok(!r.changed, 'after the apply the schema is in sync');
  r = await sync(GIT, true);   // rollback = write the previous Git version
  ok(r.changed && r.applied && !(await sync(GIT, false)).changed, 'rollback to the previous Git version works');
  console.log(`verify_spicedb_schema_live: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
