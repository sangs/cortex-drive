'use strict';
/**
 * SpiceDB schema sync: read the live schema (ReadSchema), diff it against the schema from Git, and write it (WriteSchema) only on apply.
 * Dry run is the default and writes nothing. The client is injected (the typed authzed-node promises client; fakes in tests).
 * Rollback = sync the previous Git version (SpiceDB's WriteSchema itself refuses to drop a relation or subject type that still has tuples).
 */
const crypto = require('crypto');
const cfg = require('../../config/spicedb_schema_job.json');
const { AuthzError, CODES } = require('./errors');

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
/** Trailing whitespace and the final newline are not a schema change. */
const normalize = (text) => String(text || '').replace(/[ \t]+$/gm, '').replace(/\s+$/, '');

/** A unified-style line diff (LCS; schemas are tens of lines): '  ' kept, '- ' only live, '+ ' only Git. Empty string = identical. */
function lineDiff(live, wanted) {
  const a = normalize(live).split('\n'), b = normalize(wanted).split('\n');
  if (normalize(live) === normalize(wanted)) return '';
  const lcs = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push(`  ${a[i]}`); i++; j++; }
    else if (j >= b.length || (i < a.length && lcs[i + 1][j] >= lcs[i][j + 1])) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  return out.join('\n');
}

/** The live schema text; '' only for "no schema yet" (an empty store). Any other failure (auth, network, wrong endpoint) is thrown: a diff against
 *  an empty text would hide a real problem and --apply could overwrite a live schema blindly. */
async function readLive(client, v1 = null) {
  try {
    const r = await client.promises.readSchema(v1 ? v1.ReadSchemaRequest.create({}) : {});
    return r.schemaText || '';
  } catch (e) {
    const text = String((e && (e.details || e.message)) || '').toLowerCase();
    if (cfg.no_schema_grpc_codes.includes(e && e.code) && text.includes(cfg.no_schema_message)) return '';
    throw new AuthzError(CODES.UNAVAILABLE, `could not read the live schema: ${e && e.message}`, { cause: e });
  }
}

/** -> { changed, diff, applied }. Apply writes, then re-reads and fails loudly if the live schema is not the one from Git. */
async function syncSchema({ client, v1 = null, schemaText, apply = false, out = console.log }) {
  if (!normalize(schemaText)) throw new AuthzError(CODES.NOT_CONFIGURED, 'the schema from Git is empty: refusing');
  const live = await readLive(client, v1);
  const diff = lineDiff(live, schemaText);
  const changed = diff !== '';
  out('--- diff (live -> Git) ---');
  out(changed ? diff : '(identical)');
  if (!apply || !changed) return { changed, diff, applied: false };
  await client.promises.writeSchema(v1 ? v1.WriteSchemaRequest.create({ schema: schemaText }) : { schema: schemaText });
  const after = await readLive(client, v1);
  if (normalize(after) !== normalize(schemaText)) throw new AuthzError(CODES.UNAVAILABLE, 'WriteSchema returned, but the live schema is not the one from Git');
  return { changed, diff, applied: true };
}

module.exports = { sha256, normalize, lineDiff, readLive, syncSchema };
