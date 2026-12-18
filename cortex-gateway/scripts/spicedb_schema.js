'use strict';
/**
 * The Cloud Run job `spicedb-schema` (scripts/spicedb/schema-job.sh). Dry run by default: reads the live schema and prints a diff against the schema
 * from Git; SPICEDB_SCHEMA_APPLY=1 writes it. The schema text, its git commit and sha256 are set on the job by the deploy script from the Git file;
 * this entry re-hashes the text and refuses on a mismatch. One log line per run (stdout, the Cloud Run job log):
 *   [SPICEDB-SCHEMA] mode=dry_run|apply changed=yes|no commit=<sha> schema_sha256=<x>
 * Any failure exits non-zero (the existing "job failed" alert covers it). Credentials: the preshared key is a secret-manager env var of the job;
 * the Cloud Run IAM credential is this job's own service-account ID token (utils/authz_engine/id_token.js). Same client as the gateway adapter.
 */
const cfg = require('../config/spicedb_schema_job.json');
const { buildClient, loadV1, connectionFromEnv, hostOf } = require('../utils/authz_engine/spicedb');
const { idTokenProvider } = require('../utils/authz_engine/id_token');
const { sha256, syncSchema } = require('../utils/authz_engine/schema_sync');

const need = (env, name) => { if (!env[name]) throw new Error(`${name} is not set`); return env[name]; };

/** Pure of the network: validates the job env and returns what to sync. */
function parseJobEnv(env) {
  const E = cfg.env;
  if (Buffer.byteLength(need(env, E.schema_b64)) > cfg.max_schema_bytes * 2) throw new Error('schema env value exceeds the configured limit');
  const schemaText = Buffer.from(need(env, E.schema_b64), 'base64').toString('utf8');
  const expected = need(env, E.schema_sha256);
  const commit = need(env, E.git_commit);
  if (!new RegExp(cfg.sha256_pattern).test(expected)) throw new Error(`${E.schema_sha256} is not a sha256 hex digest`);
  if (!new RegExp(cfg.commit_pattern).test(commit)) throw new Error(`${E.git_commit} is not a 40-hex git commit`);
  if (Buffer.byteLength(schemaText) > cfg.max_schema_bytes) throw new Error(`schema is ${Buffer.byteLength(schemaText)} bytes, over the limit ${cfg.max_schema_bytes}`);
  const actual = sha256(schemaText);
  if (actual !== expected) throw new Error(`schema text hashes to ${actual}, not the ${expected} the deploy recorded: redeploy the job from the Git file`);
  return { schemaText, commit, sha: actual, apply: env[E.apply] === cfg.apply_value };
}

async function main({ env = process.env, log = console.log, makeClient = null, v1 = null } = {}) {
  const job = parseJobEnv(env);
  const { endpoint, insecure } = connectionFromEnv(env);   // fails loudly when the endpoint or the key is missing
  const client = makeClient ? makeClient() : buildClient({ env, idToken: insecure ? null : idTokenProvider(`https://${hostOf(endpoint)}`) });
  const r = await syncSchema({ client, v1: v1 || (makeClient ? null : loadV1()), schemaText: job.schemaText, apply: job.apply, out: log });
  log(`${cfg.log_tag} mode=${job.apply ? 'apply' : 'dry_run'} changed=${r.changed ? 'yes' : 'no'} commit=${job.commit} schema_sha256=${job.sha}`);
  return r;
}

if (require.main === module) {
  main().then(() => process.exit(0), (e) => { console.error(`${cfg.log_tag} FAILED: ${e.message}`); process.exit(1); });
}

module.exports = { main, parseJobEnv };
