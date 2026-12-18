'use strict';
// Automated proof of the spicedb database lockdown (P1, review 2026-12-18; manual step: scripts/spicedb/lockdown.sql). Read-only.
// Input: the datastore URI secret on STDIN (postgresql://user:password@/db?host=/cloudsql/...; never an env var or argument), env SPICEDB_DB (its own database),
//      SPICEDB_PROXY_PORT (Cloud SQL Auth Proxy on 127.0.0.1). Prints findings only, never the password. Exit 0 = isolated, 1 = a finding, 2 = cannot check.
// It lists every other database of the instance (nothing hand-listed: a new database is covered automatically) and connects to each as the spicedb user.
// A connection refused with SQLSTATE 42501 (permission denied for database) is a pass; ANY other error (proxy down, timeout, too many clients, paused instance) is
// "could not verify": the check throws and the CLI exits 2, never a pass. A connection is a pass only if the role holds no table privilege and cannot create objects there.
const REFUSED = '42501';   // SQLSTATE insufficient_privilege: the only connection error that proves isolation
// Cloud SQL platform databases (config SPICEDB_LOCKDOWN_PLATFORM_DBS, e.g. cloudsqladmin) reject EVERY customer login at authentication
// (SQLSTATE 28000, pg_hba), not with 42501. For those listed databases only, 28000 is the expected refusal; anywhere else it is "could not verify".
const PLATFORM_REFUSED = '28000';
class CouldNotVerify extends Error {}
const SELF_FINDINGS = `SELECT rolsuper, rolcreaterole, rolcreatedb, pg_has_role(current_user, 'cloudsqlsuperuser', 'member') AS cloudsqlsuperuser FROM pg_roles WHERE rolname = current_user`;
const LIST_DBS = `SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate AND datname <> $1 ORDER BY datname`;
const TABLE_PRIVS = `SELECT count(*)::int AS n FROM pg_tables t WHERE t.schemaname NOT IN ('pg_catalog', 'information_schema')
  AND (has_table_privilege(current_user, quote_ident(t.schemaname) || '.' || quote_ident(t.tablename), 'SELECT')
    OR has_table_privilege(current_user, quote_ident(t.schemaname) || '.' || quote_ident(t.tablename), 'INSERT')
    OR has_table_privilege(current_user, quote_ident(t.schemaname) || '.' || quote_ident(t.tablename), 'UPDATE')
    OR has_table_privilege(current_user, quote_ident(t.schemaname) || '.' || quote_ident(t.tablename), 'DELETE'))`;
const CREATE_PRIVS = `SELECT count(*)::int AS n FROM pg_namespace n WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
  AND has_schema_privilege(current_user, n.nspname, 'CREATE')`;

function parseUri(uri) {
    const m = /^postgres(?:ql)?:\/\/([^:@/]+):([^@]*)@/.exec(uri || '');
    if (!m) throw new Error('SPICEDB_URI is not a postgresql URI');
    return { user: decodeURIComponent(m[1]), password: decodeURIComponent(m[2]) };
}

// connect(database) -> client ({query, end}) or throws. Injected so tests need no database.
async function checkLockdown({ connect, ownDb, log, platformDbs = [] }) {
    const findings = [];
    const own = await connect(ownDb);
    try {
        const s = (await own.query(SELF_FINDINGS)).rows[0];
        if (!s) findings.push('own role not found');
        else for (const k of ['rolsuper', 'rolcreaterole', 'rolcreatedb', 'cloudsqlsuperuser']) if (s[k]) findings.push(`the role has ${k}`);
        const dbs = (await own.query(LIST_DBS, [ownDb])).rows.map((r) => r.datname);
        if (dbs.length === 0) findings.push('no other database listed: the check cannot be trusted');
        await own.end();
        for (const db of dbs) {
            let c;
            try { c = await connect(db); } catch (e) {
                if (e && e.code === REFUSED) { log(`  ${db}: connection refused (permission denied for database): ok`); continue; }
                if (e && e.code === PLATFORM_REFUSED && platformDbs.includes(db)) { log(`  ${db}: Cloud SQL platform database, every customer login refused (28000): ok`); continue; }
                throw new CouldNotVerify(`${db}: connection failed with ${(e && (e.code || e.message)) || 'an unknown error'} (not a permission denial)`);
            }
            try {
                const t = (await c.query(TABLE_PRIVS)).rows[0].n;
                const w = (await c.query(CREATE_PRIVS)).rows[0].n;
                if (t > 0) findings.push(`${db}: the role holds privileges on ${t} table(s)`);
                if (w > 0) findings.push(`${db}: the role can create objects in ${w} schema(s)`);
                if (t === 0 && w === 0) log(`  ${db}: connects (PUBLIC default) but holds no table privilege and cannot create objects: ok`);
            } finally { await c.end(); }
        }
    } finally { try { await own.end(); } catch (_) { /* already closed */ } }
    return findings;
}

async function main() {
    const { Client } = require('../../cortex-gateway/node_modules/pg');
    const { user, password } = parseUri(require('fs').readFileSync(0, 'utf8').trim());
    const ownDb = process.env.SPICEDB_DB;
    const port = Number(process.env.SPICEDB_PROXY_PORT);
    if (!ownDb || !port) throw new Error('SPICEDB_DB and SPICEDB_PROXY_PORT are required');
    const connect = async (database) => { const c = new Client({ host: '127.0.0.1', port, user, password, database, connectionTimeoutMillis: 10000 }); await c.connect(); return c; };
    const platformDbs = (process.env.SPICEDB_LOCKDOWN_PLATFORM_DBS || '').split(/[\s,]+/).filter(Boolean);
    const findings = await checkLockdown({ connect, ownDb, log: (l) => console.log(l), platformDbs });
    for (const f of findings) console.error(`LOCKDOWN FINDING: ${f}`);
    process.exit(findings.length ? 1 : 0);
}
if (require.main === module) main().catch((e) => { console.error(`lockdown check could not run: ${e.message}`); process.exit(2); });
module.exports = { checkLockdown, parseUri, CouldNotVerify };
