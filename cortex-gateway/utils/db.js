'use strict';
/**
 * Cloud SQL connection pool for the cortexdrive_app database.
 *
 * Used for share_grants table operations. The authorization tuple store lives in
 * Permify's own PostgreSQL database on the same Cloud SQL instance — this pool
 * connects to the application database only.
 *
 * Env vars:
 *   CLOUD_SQL_INSTANCE  — instance connection name (project:region:instance)
 *   DB_NAME             — database name (default: cortexdrive_app)
 *   DB_USER             — postgres user
 *   DB_PASSWORD         — postgres password
 *   DB_HOST             — used instead of Cloud SQL connector when set (local dev)
 *   DB_PORT             — postgres port (default: 5432, local dev only)
 */

const { Pool, Client } = require('pg');

// Connection budget on cortex-openfga-db (db-f1-micro: 25 connections, 3 reserved for superuser, 2 used by
// Cloud SQL admin → 20 for apps). Shared with Permify (4 × 2 instances; OpenFGA was decommissioned 2026-10-21), so the gateway
// gets 2 per instance × up to 5 instances = 10 (S2-32, 2026-10-21: bursts exhausted the database when this
// pool was 5 and the others were at their defaults). Idle connections are released quickly so a burst
// doesn't hold slots. Overridable for local development only.
const DB_POOL_MAX = parseInt(process.env.DB_POOL_MAX || '2', 10);
const DB_POOL_IDLE_TIMEOUT_MS = 10000;
const DB_POOL_CONNECTION_TIMEOUT_MS = 10000;

let _pool = null;

async function getPool() {
  if (_pool) return _pool;

  const instanceConnectionName = process.env.CLOUD_SQL_INSTANCE;
  const dbName   = process.env.DB_NAME     || 'cortexdrive_app';
  const dbUser   = process.env.DB_USER     || 'postgres';
  const dbPass   = process.env.DB_PASSWORD || '';
  const dbHost   = process.env.DB_HOST;    // set for local dev only
  const dbPort   = parseInt(process.env.DB_PORT || '5432', 10);

  if (dbHost) {
    // Local development — direct TCP connection
    _pool = new Pool({
      host:     dbHost,
      port:     dbPort,
      database: dbName,
      user:     dbUser,
      password: dbPass,
      max:      DB_POOL_MAX,   // the local/proxy path honours the same cap (pg's default is 10: a laptop run would exceed the budget row)
      idleTimeoutMillis:       DB_POOL_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: DB_POOL_CONNECTION_TIMEOUT_MS,
    });
  } else if (instanceConnectionName) {
    // Cloud Run — connect via the Unix socket created by the Cloud Run sidecar
    // (enabled by --add-cloudsql-instances in build-deploy-gateway.sh).
    // Do NOT use @google-cloud/cloud-sql-connector here — it requires either a
    // private IP (which this instance does not have) or Cloud Run's built-in
    // socket is the correct path anyway.
    _pool = new Pool({
      host:     `/cloudsql/${instanceConnectionName}`,
      database: dbName,
      user:     dbUser,
      password: dbPass,
      max:      DB_POOL_MAX,
      idleTimeoutMillis:       DB_POOL_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: DB_POOL_CONNECTION_TIMEOUT_MS,
    });
  } else {
    throw new Error('Neither DB_HOST nor CLOUD_SQL_INSTANCE is set — cannot connect to Cloud SQL');
  }

  _pool.on('error', (err) => {
    console.error('[db] Unexpected pool error', err.message);
  });

  return _pool;
}

/**
 * Execute a parameterized query against cortexdrive_app.
 * @param {string} text   — SQL with $1, $2, ... placeholders
 * @param {Array}  values — parameter array
 */
async function query(text, values = []) {
  const pool = await getPool();
  return pool.query(text, values);
}

/**
 * Run fn(client) inside one transaction on one connection: BEGIN, COMMIT on success, ROLLBACK on any error (rethrown).
 * client.query has the same signature as query(). Used by the authorization outbox (D-40 §3.2): a share's rows and its
 * outbox rows commit together or not at all.
 */
async function withTransaction(fn) {
  const pool = await getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Release the pool (scripts call it through runScript's closers; a long-lived server never does). Safe to call when no pool was opened. */
async function close() {
  const p = _pool; _pool = null;
  if (p) await p.end();
}

/**
 * ONE dedicated connection outside the pool, with the same connection settings (local TCP or the Cloud SQL socket). The maintenance entry holds
 * its advisory lock on it and polls with short-lived ones (scripts/maintenance_run.js; scripts/config budget registry counts them). The caller closes it.
 */
async function createDedicatedClient() {
  const dbHost = process.env.DB_HOST;
  const instance = process.env.CLOUD_SQL_INSTANCE;
  if (!dbHost && !instance) throw new Error('Neither DB_HOST nor CLOUD_SQL_INSTANCE is set — cannot connect to Cloud SQL');
  const client = new Client({
    host:     dbHost || `/cloudsql/${instance}`,
    ...(dbHost ? { port: parseInt(process.env.DB_PORT || '5432', 10) } : {}),
    database: process.env.DB_NAME     || 'cortexdrive_app',
    user:     process.env.DB_USER     || 'postgres',
    password: process.env.DB_PASSWORD || '',
    connectionTimeoutMillis: DB_POOL_CONNECTION_TIMEOUT_MS,
  });
  client.on('error', (err) => console.error('[db] dedicated client error', err.message));
  await client.connect();
  return client;
}

module.exports = { query, withTransaction, close, createDedicatedClient };
