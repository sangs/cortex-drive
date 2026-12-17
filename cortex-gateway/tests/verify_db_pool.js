'use strict';
// utils/db.js: BOTH connection paths (local DB_HOST and the Cloud SQL socket) cap the pool with DB_POOL_MAX and carry the timeouts; the dedicated client
// uses the same settings. A fake `pg` records the configs; no database is touched.
const assert = require('assert');
const Module = require('module');
let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

const made = { pools: [], clients: [] };
class Pool { constructor(c) { this.c = c; made.pools.push(c); } on() {} async end() {} }
class Client { constructor(c) { this.c = c; made.clients.push(c); } on() {} async connect() {} }
const realLoad = Module._load;
Module._load = (req, ...rest) => (req === 'pg' ? { Pool, Client } : realLoad(req, ...rest));

function load(env) {
    for (const k of ['DB_HOST', 'DB_PORT', 'DB_POOL_MAX', 'CLOUD_SQL_INSTANCE', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) delete process.env[k];
    Object.assign(process.env, env);
    delete require.cache[require.resolve('../utils/db')];
    return require('../utils/db');
}

(async () => {
    for (const [label, env, host] of [['local', { DB_HOST: '127.0.0.1', DB_PORT: '5432' }, '127.0.0.1'], ['socket', { CLOUD_SQL_INSTANCE: 'p:r:i' }, '/cloudsql/p:r:i']]) {
        for (const [max, want] of [[undefined, 2], ['1', 1]]) {
            made.pools.length = 0; made.clients.length = 0;
            const db = load({ ...env, ...(max ? { DB_POOL_MAX: max } : {}) });
            await db.query('select 1').catch(() => {});
            const c = made.pools[0];
            eq([c.host, c.max, c.idleTimeoutMillis, c.connectionTimeoutMillis], [host, want, 10000, 10000], `${label} pool honours DB_POOL_MAX=${max || 'default'} and the timeouts`);
        }
        made.clients.length = 0;
        const dedicated = await load(env).createDedicatedClient();
        eq([made.clients[0].host, made.clients[0].connectionTimeoutMillis], [host, 10000], `${label} dedicated client uses the same host and timeout`);
        ok_(dedicated);
    }
    function ok_(x) { assert.ok(x); passed++; }
    await assert.rejects(load({}).createDedicatedClient(), /Neither DB_HOST nor CLOUD_SQL_INSTANCE/); passed++;
    console.log(`verify_db_pool: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
