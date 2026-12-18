'use strict';
/**
 * SpiceDB schema sync: compare the live schema with the schema from Git, and write it (WriteSchema) only on apply.
 * Dry run is the default and writes nothing. The client is injected (the typed authzed-node promises client; fakes in tests).
 * The comparison is SEMANTIC and done by SpiceDB itself (DiffSchema): ReadSchema returns a canonical text rebuilt from the stored definitions
 * (verified against the pinned v1.57.1: definitions reordered, comments moved, indent and parentheses rewritten, file header dropped), so a text
 * comparison would report a change on every run and fail every apply's verification. A comment-only edit is therefore "no change" (nothing to write).
 * Rollback = sync the previous Git version (WriteSchema itself refuses to drop a relation or subject type that still has tuples).
 */
const crypto = require('crypto');
const cfg = require('../../config/spicedb_schema_job.json');
const { AuthzError, CODES } = require('./errors');

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const blank = (text) => !String(text || '').trim();
const fullyConsistent = (v1) => (v1 ? v1.Consistency.create({ requirement: { oneofKind: 'fullyConsistent', fullyConsistent: true } }) : { requirement: { oneofKind: 'fullyConsistent', fullyConsistent: true } });

/** True when the store has a schema; false only for "no schema yet" (an empty store). Any other failure (auth, network, wrong endpoint) is
 *  thrown: --apply must never overwrite a live schema it could not read. */
async function hasLiveSchema(client, v1 = null) {
  try {
    await client.promises.readSchema(v1 ? v1.ReadSchemaRequest.create({}) : {});
    return true;
  } catch (e) {
    const text = String((e && (e.details || e.message)) || '').toLowerCase();
    if (cfg.no_schema_grpc_codes.includes(e && e.code) && text.includes(cfg.no_schema_message)) return false;
    throw new AuthzError(CODES.UNAVAILABLE, `could not read the live schema: ${e && e.message}`, { cause: e });
  }
}

/** The semantic differences live -> Git, one readable line each: "<kind> <parent>.<name>". */
async function semanticDiff(client, schemaText, v1 = null) {
  const req = { consistency: fullyConsistent(v1), comparisonSchema: schemaText };
  let r;
  try { r = await client.promises.diffSchema(v1 ? v1.DiffSchemaRequest.create(req) : req); }
  catch (e) { throw new AuthzError(CODES.UNAVAILABLE, `DiffSchema failed: ${e && e.message}`, { cause: e }); }
  return (r.diffs || []).map((d) => {
    const kind = d.diff && d.diff.oneofKind;
    const body = (d.diff && d.diff[kind]) || {};
    return `${kind} ${body.parentDefinitionName ? `${body.parentDefinitionName}.` : ''}${body.name || ''}`.trim();
  });
}

/** -> { changed, diff, applied }. Apply writes, then diffs again and fails loudly if SpiceDB still sees a difference. */
async function syncSchema({ client, v1 = null, schemaText, apply = false, out = console.log }) {
  if (blank(schemaText)) throw new AuthzError(CODES.NOT_CONFIGURED, 'the schema from Git is empty: refusing');
  const live = await hasLiveSchema(client, v1);
  const lines = live ? await semanticDiff(client, schemaText, v1) : ['(no schema defined yet: the whole schema will be written)'];
  const changed = lines.length > 0;
  out('--- semantic diff (live -> Git, by SpiceDB DiffSchema) ---');
  out(changed ? lines.join('\n') : '(identical)');
  if (!apply || !changed) return { changed, diff: lines.join('\n'), applied: false };
  await client.promises.writeSchema(v1 ? v1.WriteSchemaRequest.create({ schema: schemaText }) : { schema: schemaText });
  const left = await semanticDiff(client, schemaText, v1);
  if (left.length) throw new AuthzError(CODES.UNAVAILABLE, `WriteSchema returned, but the live schema still differs from Git: ${left.join('; ')}`);
  return { changed, diff: lines.join('\n'), applied: true };
}

module.exports = { sha256, hasLiveSchema, semanticDiff, syncSchema };
