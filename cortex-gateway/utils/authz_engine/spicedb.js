'use strict';
/**
 * SpiceDB backend over the typed gRPC client (@authzed/authzed-node, Apache-2.0). Typed requests cannot express an unknown
 * field (design section 5, row 4). Every write and delete is built by builders.js and sent as WriteRelationships
 * (TOUCH / DELETE of the FULL relationship); the filter API DeleteRelationships is never used (section 7).
 * ZedTokens (section 6): each write returns one, recorded under the write mutex; each read is at_least_as_fresh(latest token),
 * or fully_consistent when no usable token exists (degraded mode). A client is injected in tests (fakes, no network).
 */
const cfg = require('../../config/authz_engine.json');
const B = require('./builders');
const { AuthzError, CODES } = require('./errors');

const E = cfg.env;
const LOCK_REL = cfg.lock.relation;

/** Per-call deadline: unary calls get timeout_ms, streaming calls (ReadRelationships, LookupResources, LookupSubjects) get stream_timeout_ms.
 *  Built on the library's interceptor, which only sets a deadline when none is present. */
function deadlineInterceptor(options, nextCall) {
  const stream = !!(options.method_definition && options.method_definition.responseStream);
  return require('@authzed/authzed-node').deadlineInterceptor(stream ? cfg.stream_timeout_ms : cfg.timeout_ms)(options, nextCall);
}

/** One rule in both ports: `[v6]` or `[v6]:port` (brackets required for IPv6 with a port; a malformed bracket form is an AuthzError);
 *  any other value with two or more colons is a bare IPv6 address compared whole; otherwise `host` or `host:port`. */
function hostOf(endpoint) {
  if (endpoint.startsWith('[')) {
    const br = /^\[([^\]]+)\](?::\d+)?$/.exec(endpoint);
    if (!br) throw new AuthzError(CODES.NOT_CONFIGURED, `${E.spicedb_endpoint} "${endpoint}" is not a valid [ipv6]:port endpoint`);
    return br[1];
  }
  return (endpoint.match(/:/g) || []).length >= 2 ? endpoint : endpoint.replace(/:\d+$/, '');
}

function connectionFromEnv(env = process.env) {
  const endpoint = env[E.spicedb_endpoint];
  const key = env[E.spicedb_preshared_key];
  if (!endpoint) throw new AuthzError(CODES.NOT_CONFIGURED, `${E.spicedb_endpoint} is not set`);
  if (!key) throw new AuthzError(CODES.NOT_CONFIGURED, `${E.spicedb_preshared_key} is not set (a secret-manager value, never a default)`);
  const insecure = env[E.spicedb_insecure] === '1';
  // Plaintext carries the preshared key: only to a loopback host (local tests), never to a network address by a stray env flag.
  const host = hostOf(endpoint);
  if (insecure && !cfg.insecure_allowed_hosts.includes(host)) {
    throw new AuthzError(CODES.NOT_CONFIGURED, `${E.spicedb_insecure}=1 is allowed only for ${cfg.insecure_allowed_hosts.join(', ')} (got "${host}")`);
  }
  return { endpoint, key, insecure };
}

/** The one place a SpiceDB gRPC client is built (the adapter and the schema job both use it): deadline for every call, TLS unless loopback,
 *  and, when `idToken` (an async () => Google ID token) is given, the Cloud Run IAM credential in X-Serverless-Authorization. */
function buildClient({ v1, env = process.env, idToken = null } = {}) {
  const { endpoint, key, insecure } = connectionFromEnv(env);
  const V = v1 || require('@authzed/authzed-node').v1;
  const interceptors = [deadlineInterceptor];
  if (idToken) interceptors.push(require('./id_token').serverlessAuthInterceptor(idToken));
  return V.NewClient(key, endpoint, insecure ? V.ClientSecurity.INSECURE_PLAINTEXT_CREDENTIALS : V.ClientSecurity.SECURE, undefined, { interceptors });
}

function create({ v1, client, tokenStore, env = process.env, log = console, idToken = null } = {}) {
  const lib = () => v1 || require('@authzed/authzed-node').v1;
  let _client = client || null;
  // One deadline for EVERY call, unary and streaming alike: the library's stream helpers drop per-call options, an interceptor does not.
  const api = () => (_client = _client || buildClient({ v1, env, idToken }));
  const P = () => api().promises;
  const rpc = (name, req) => P()[name](req);   // the deadline (config timeout_ms < lock TTL) is set on the client, see api()
  const configured = () => !!(_client || env[E.spicedb_endpoint]);
  // a client built here (not injected) needs a shared token store in spicedb mode; index.js enforces that

  // --- error mapping -------------------------------------------------------------------------------------------------
  function mapError(e) {
    if (e instanceof AuthzError) return e;
    const code = e && (e.code !== undefined ? e.code : e.status);
    if (cfg.unavailable_grpc_codes.includes(code)) return new AuthzError(CODES.UNAVAILABLE, `engine unavailable (${e.message})`, { cause: e });
    // Only a refused REVISION is a token problem: a bare INVALID_ARGUMENT/FAILED_PRECONDITION can equally be a bad id or a schema
    // error, which must surface, not silently degrade. SpiceDB sends no ErrorInfo reason for this case, so the details text decides.
    const text = String((e && (e.details || e.message)) || '').toLowerCase();
    if (cfg.consistency.invalid_token_grpc_codes.includes(code) && cfg.consistency.invalid_token_messages.some((m) => text.includes(m))) {
      return new AuthzError(CODES.INVALID_TOKEN, e.message, { cause: e });
    }
    return e;
  }
  async function call(fn) { try { return await fn(); } catch (e) { throw mapError(e); } }

  // --- typed object builders -----------------------------------------------------------------------------------------
  const ref = (type, id) => lib().ObjectReference.create({ objectType: type, objectId: String(id) });
  const subjectRef = (s) => lib().SubjectReference.create({ object: ref(s.type, s.id), optionalRelation: s.relation || '' });
  function toRelationship(spec) {
    const rel = lib().Relationship.create({
      resource: ref(spec.resource.type, spec.resource.id),
      relation: B.toEngineRelation(spec.relation),
      subject: subjectRef(spec.subject),
    });
    if (spec.expiresAt) rel.optionalExpiresAt = { seconds: BigInt(Math.floor(spec.expiresAt.getTime() / 1000)), nanos: 0 };
    return rel;
  }
  const FULL = () => lib().Consistency.create({ requirement: { oneofKind: 'fullyConsistent', fullyConsistent: true } });
  const ATLEAST = (token) => lib().Consistency.create({ requirement: { oneofKind: 'atLeastAsFresh', atLeastAsFresh: lib().ZedToken.create({ token }) } });

  async function pickConsistency() {
    if (!tokenStore) return { c: FULL(), fresh: false, degraded: false };
    if (await tokenStore.isDegraded()) return { c: FULL(), fresh: false, degraded: true };
    const t = await tokenStore.read();
    return t ? { c: ATLEAST(t), fresh: true, degraded: false } : { c: FULL(), fresh: false, degraded: false };
  }
  /** Run a read at the latest token; an unusable token degrades to fully_consistent once (fails closed, never stale). */
  async function read(op) {
    const { c, fresh, degraded } = await pickConsistency();
    try { return await op(c, degraded); }
    catch (e) {
      const m = mapError(e);
      if (fresh && m.code === CODES.INVALID_TOKEN) {
        if (tokenStore) await tokenStore.markDegraded('engine refused the recorded token');
        return call(() => op(FULL(), true));
      }
      throw m;
    }
  }
  // A check never records a token. The single exception: a FULLY CONSISTENT read made while degraded may seed the store, under the
  // write mutex and only if still degraded (token_store.seedWhileDegraded); anything else could regress the token.
  const reseed = async (token, degraded) => { if (tokenStore && token && degraded) await tokenStore.seedWhileDegraded(token); };

  // --- writes --------------------------------------------------------------------------------------------------------
  /** Apply validated specs. `writes` are TOUCHed, `deletes` are deleted exactly. One call per <= write_batch_max, order kept. */
  async function apply({ writes = [], deletes = [] }) {
    const V = lib();
    const updates = [
      ...deletes.map((s) => ({ op: V.RelationshipUpdate_Operation.DELETE, rel: B.deleteSpec(s) })),
      ...writes.map((s) => ({ op: V.RelationshipUpdate_Operation.TOUCH, rel: B.writeSpec(s) })),
    ];
    if (!updates.length) return null;
    const run = async (lock) => {
      let last = null;
      for (const batch of B.chunk(updates)) {
        if (lock) await lock.renew();   // the lock outlives every call: TTL > deadline, renewed per batch
        const resp = await call(() => rpc('writeRelationships', V.WriteRelationshipsRequest.create({
          updates: batch.map((u) => V.RelationshipUpdate.create({ operation: u.op, relationship: toRelationship(u.rel) })),
        })));
        last = resp && resp.writtenAt && resp.writtenAt.token;
        if (lock) await lock.record(last);   // ownership checked atomically; never throws after the write
      }
      return last;
    };
    if (!tokenStore) return run(null);
    const last = await tokenStore.withWriteLock(run);
    // The write is applied, but a token older than it may still sit in Redis and could not be removed (Redis unreachable): other instances
    // could read at the old revision. Report it so the caller retries (writes and deletes are idempotent) and the alert fires; never silent (AP-31).
    if (typeof tokenStore.hasOwedStaleDelete === 'function' && tokenStore.hasOwedStaleDelete()) {
      log.error('[AUTHZ-TOKEN] ALERT write applied but its consistency token could not be stored and the stale token could not be removed');
      throw new AuthzError(CODES.TOKEN_UNSYNCED, 'the write was applied but the consistency token store is unreachable; retry is idempotent');
    }
    return last;
  }
  const write = (spec) => apply({ writes: [spec] });
  const del = (spec) => apply({ deletes: [spec] });

  // --- reads ---------------------------------------------------------------------------------------------------------
  async function pages(fetchPage) {
    const out = [];
    let cursor;
    for (;;) {
      const page = await fetchPage(cursor, cfg.page_size);
      if (!page.length) return out;
      out.push(...page);
      cursor = page[page.length - 1].afterResultCursor;
      if (!cursor) throw new AuthzError(CODES.PAGE_INCOMPLETE, 'engine returned a full page without a cursor');
    }
  }
  const fromRel = (r) => ({
    entity: { type: r.resource.objectType, id: r.resource.objectId },
    relation: B.fromEngineRelation(r.relation),
    subject: { type: r.subject.object.objectType, id: r.subject.object.objectId, ...(r.subject.optionalRelation ? { relation: r.subject.optionalRelation } : {}) },
    ...(r.optionalExpiresAt ? { expiresAt: new Date(Number(r.optionalExpiresAt.seconds) * 1000) } : {}),
  });

  /** readRelationships({ resourceType, resourceId?, relation?, subjectType?, subjectId? }) -> every page, never truncated. */
  async function readRelationships(f) {
    if (!f || !f.resourceType) throw new AuthzError(CODES.UNSCOPED_DELETE, 'refusing an unscoped relationship read');
    if (f.resourceId) B.validateId(f.resourceId, 'resource');
    if (f.subjectId) B.validateId(f.subjectId, 'subject');
    const V = lib();
    const rows = await read((c) => pages(async (cursor, limit) => {
      const req = V.ReadRelationshipsRequest.create({
        consistency: c, optionalLimit: limit, optionalCursor: cursor,
        relationshipFilter: V.RelationshipFilter.create({
          resourceType: f.resourceType, optionalResourceId: f.resourceId ? String(f.resourceId) : '',
          optionalRelation: f.relation ? B.toEngineRelation(f.relation) : '',
          optionalSubjectFilter: f.subjectType ? V.SubjectFilter.create({ subjectType: f.subjectType, optionalSubjectId: f.subjectId ? String(f.subjectId) : '' }) : undefined,
        }),
      });
      return call(() => rpc('readRelationships', req));
    }));
    return rows.map((r) => fromRel(r.relationship));
  }

  async function checkPermission(nodeId, principal, permission = 'can_view') {
    if (!configured()) return false;
    const V = lib();
    const subject = principalFor(principal);
    B.validateId(nodeId, 'node'); B.validateId(subject.id, 'principal');
    return read(async (c, degraded) => {
      const resp = await call(() => rpc('checkPermission', V.CheckPermissionRequest.create({
        consistency: c, resource: ref('node', nodeId), permission: B.toEnginePermission(permission), subject: subjectRef(subject),
      })));
      if (resp.checkedAt) await reseed(resp.checkedAt.token, degraded);
      return resp.permissionship === V.CheckPermissionResponse_Permissionship.HAS_PERMISSION;
    });
  }
  /** pairs: [{ nodeId, principal, permission }] -> booleans in order (native CheckBulkPermissions, <= page_size per call). */
  async function checkBulk(pairs) {
    if (!configured() || !pairs.length) return pairs.map(() => false);
    const V = lib();
    for (const p of pairs) { B.validateId(p.nodeId, 'node'); B.validateId(principalFor(p.principal).id, 'principal'); }
    const out = [];
    for (const batch of B.chunk(pairs, cfg.page_size)) {
      const items = batch.map((p) => V.CheckBulkPermissionsRequestItem.create({
        resource: ref('node', p.nodeId), permission: B.toEnginePermission(p.permission || 'can_view'), subject: subjectRef(principalFor(p.principal)),
      }));
      let wasDegraded = false;
      const resp = await read((c, d) => { wasDegraded = !!d; return call(() => rpc('checkBulkPermissions', V.CheckBulkPermissionsRequest.create({ consistency: c, items }))); });
      if (resp.pairs.length !== batch.length) throw new AuthzError(CODES.PAGE_INCOMPLETE, 'bulk check returned a different number of answers');
      for (const pair of resp.pairs) {
        const item = pair.response && pair.response.oneofKind === 'item' ? pair.response.item : null;
        if (!item) throw new AuthzError(CODES.UNAVAILABLE, 'bulk check item failed');   // fail closed, loudly
        out.push(item.permissionship === V.CheckPermissionResponse_Permissionship.HAS_PERMISSION);
      }
      if (resp.checkedAt) await reseed(resp.checkedAt.token, wasDegraded);
    }
    return out;
  }
  async function listViewableNodeIds(principal) {
    if (!configured()) return null;
    const V = lib();
    const subject = principalFor(principal);
    B.validateId(subject.id, 'principal');
    const rows = await read((c) => pages(async (cursor, limit) => call(() => rpc('lookupResources', V.LookupResourcesRequest.create({
      consistency: c, resourceObjectType: 'node', permission: B.toEnginePermission('can_view'), subject: subjectRef(subject),
      optionalLimit: limit, optionalCursor: cursor,
    })))));
    return rows.map((r) => r.resourceObjectId);
  }
  async function lookupSubjects(nodeId, subjectType = 'user') {
    const V = lib();
    B.validateId(nodeId, 'node');
    const rows = await read((c) => call(() => rpc('lookupSubjects', V.LookupSubjectsRequest.create({
      consistency: c, resource: ref('node', nodeId), permission: B.toEnginePermission('can_view'), subjectObjectType: subjectType,
    }))));
    return rows.map((r) => r.subject.subjectObjectId);
  }
  async function exportAll() {
    const all = [];
    for (const type of cfg.resource_types) {
      if (cfg.relations[type]) all.push(...await readRelationships({ resourceType: type }));
    }
    return all;
  }

  const principalFor = B.principalFor;

  // --- domain functions (same names and shapes as the legacy module; see index.js for the aliases) -------------------------
  const node = (id) => ({ type: 'node', id: String(id) });
  const spec = (resource, relation, subject, expiresAt) => ({ resource, relation, subject, ...(expiresAt ? { expiresAt } : {}) });
  const userNodeFilter = (nodeId, relation) => ({ resourceType: 'node', resourceId: nodeId, relation });

  return {
    configured, checkPermission, checkBulk, listViewableNodeIds, lookupSubjects, readRelationships, exportAll, apply, principalFor,
    writeTuple: (t, id, relation, subject, expiresAt) => (B.assertNotWildcardRelation(relation), write(spec({ type: t, id: String(id) }, relation, subject, expiresAt))),
    deleteTuple: (t, id, relation, subject) => del(spec({ type: t, id: String(id) }, relation, subject)),
    deleteUserTuple: (t, id, relation, userId) => del(spec({ type: t, id: String(id) }, relation, { type: 'user', id: userId })),
    writeNodeOwner: (nodeId, userId) => write(spec(node(nodeId), 'owner', { type: 'user', id: userId })),
    writeParent: (child, parent) => write(spec(node(child), 'parent', { type: 'node', id: String(parent) })),
    shareNodeWithUser: (nodeId, sub, expiresAt) => write(spec(node(nodeId), 'shared_viewer', { type: 'user', id: sub }, expiresAt)),
    shareNodeWithGroup: (nodeId, groupId, expiresAt) => write(spec(node(nodeId), 'shared_viewer', { type: 'group', id: groupId, relation: 'member' }, expiresAt)),
    shareNodeWithLink: (nodeId, linkId, expiresAt) => write(spec(node(nodeId), 'shared_viewer', { type: 'share_link', id: linkId }, expiresAt)),
    revokeNodeAccess: (nodeId, subject, relation = 'shared_viewer') => del(spec(node(nodeId), relation, subject)),
    revokeNodeLink: (nodeId, linkId) => del(spec(node(nodeId), 'shared_viewer', { type: 'share_link', id: linkId })),
    makeNodeTenantWide: (nodeId, orgId) => write(spec(node(nodeId), 'tenant_viewer', { type: 'org', id: orgId, relation: 'member' })),
    removeNodeTenantWide: (nodeId, orgId) => del(spec(node(nodeId), 'tenant_viewer', { type: 'org', id: orgId, relation: 'member' })),
    addGroupMember: (groupId, sub) => write(spec({ type: 'group', id: groupId }, 'member', { type: 'user', id: sub })),
    removeGroupMember: (groupId, sub) => del(spec({ type: 'group', id: groupId }, 'member', { type: 'user', id: sub })),
    writeOrgRelation: (orgId, relation, userId) => write(spec({ type: 'org', id: orgId }, relation, { type: 'user', id: userId })),
    deleteOrgRelation: (orgId, relation, userId) => del(spec({ type: 'org', id: orgId }, relation, { type: 'user', id: userId })),
    /** The lock is written and removed as a unit: one call, all wildcard tuples (AP-31 pairing). */
    writePrivacyAttribute: (nodeId, isPrivate) => (isPrivate ? apply({ writes: B.lockSpecs(String(nodeId)) }) : apply({ deletes: B.lockSpecs(String(nodeId)) })),
    async listNodeAccess(nodeId, relation = '') {
      if (!configured()) return [];
      if (!nodeId) throw new AuthzError(CODES.UNSCOPED_DELETE, 'refusing an unscoped node read');
      const rows = await readRelationships(userNodeFilter(nodeId, relation));
      return rows.filter((t) => t.relation !== LOCK_REL);   // the lock is not a share row (Manage Access parity)
    },
    async listRelationships(entityType, relation) {
      if (!entityType || !relation) throw new AuthzError(CODES.UNSCOPED_DELETE, 'refusing an unscoped relationship listing');
      return readRelationships({ resourceType: entityType, relation });
    },
    async listOrgRelations(orgId) {
      if (!orgId) throw new AuthzError(CODES.UNSCOPED_DELETE, 'refusing an unscoped org relationship read');
      const rows = await readRelationships({ resourceType: 'org', resourceId: orgId });
      return rows.filter((t) => t.subject.type === 'user').map((t) => ({ relation: t.relation, userId: t.subject.id }));
    },
    async listSubjectTuples(userId, entityTypes) {
      if (!userId) throw new AuthzError(CODES.UNSCOPED_DELETE, 'refusing an unscoped subject read');
      const out = [];
      for (const type of entityTypes) {
        const rows = await readRelationships({ resourceType: type, subjectType: 'user', subjectId: userId });
        for (const t of rows) if (t.subject.id === String(userId) && !t.subject.relation) out.push({ entityType: t.entity.type, entityId: t.entity.id, relation: t.relation });
      }
      return out;
    },
  };
}

/** The typed request/response classes, for callers outside the adapter (the guard test allows the library only inside authz_engine). */
const loadV1 = () => require('@authzed/authzed-node').v1;

module.exports = { create, buildClient, loadV1, connectionFromEnv, deadlineInterceptor, hostOf };
