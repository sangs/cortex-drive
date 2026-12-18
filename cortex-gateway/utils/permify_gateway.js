'use strict';
/**
 * Permify REST API client for the gateway.
 *
 * Mirrors the functions in src/mcp_server/permify_utils.py for the Node.js layer.
 * Uses node-fetch for HTTP calls — already a gateway dependency.
 *
 * Env vars:
 *   PERMIFY_API_URL   — base URL of cortex-permify Cloud Run service
 *   PERMIFY_TENANT_ID — Permify tenant (default: "cortex-drive")
 *   PERMIFY_MAX_DEPTH — LookupEntity depth (default: PERMIFY_LOOKUP_DEPTH = schema_guard.PERMIFY_LOOKUP_DEPTH)
 *   PERMIFY_API_TOKEN — LOCAL OVERRIDE ONLY: a Google ID token pasted by hand for local scripts
 *                       (`gcloud auth print-identity-token`, expires in ~1 h). Never set on Cloud Run: there the
 *                       service fetches its own short-lived OIDC token per call (_getToken below).
 *                       Design: documents/security/permify-service-authentication.md
 */

const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));

function baseUrl()  { return (process.env.PERMIFY_API_URL || 'http://localhost:3476').replace(/\/$/, ''); }
function tenant()   { return process.env.PERMIFY_TENANT_ID || 'cortex-drive'; }
// Copy of schema_guard.PERMIFY_LOOKUP_DEPTH (S2-104); tests/ontology/test_permify_depth.py fails if they differ.
const PERMIFY_LOOKUP_DEPTH = 8;
const DEPTH_NOT_ENOUGH = 'ERROR_CODE_DEPTH_NOT_ENOUGH';
function maxDepth() { return parseInt(process.env.PERMIFY_MAX_DEPTH || String(PERMIFY_LOOKUP_DEPTH), 10); }
function configured() { return !!process.env.PERMIFY_API_URL; }

// Fetch a fresh GCP OIDC ID token (audience = Permify URL) for this service's own account; cortex-permify is
// --no-allow-unauthenticated and only the gateway/MCP/Bento/worker accounts hold run.invoker on it.
// A PERMIFY_API_TOKEN env var takes precedence: a manual local override, never set on Cloud Run.
// Returns null in local dev (NODE_ENV !== 'production') so no auth header is sent (a local Permify needs none).
// Cloud Run sets K_SERVICE on every service revision and CLOUD_RUN_JOB on every job execution.
function _onCloudRun() { return !!(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB); }
let _overrideWarned = false;

async function _getToken() {
  const override = process.env.PERMIFY_API_TOKEN;
  // T1 (permify-service-authentication.md §7): on Cloud Run the override is ignored, so a pasted (expired, or
  // another identity's) token can never replace this service's own short-lived identity.
  if (override && !_onCloudRun()) return `Bearer ${override}`;
  if (override && !_overrideWarned) {
    _overrideWarned = true;
    console.warn('[OIDC/Permify] PERMIFY_API_TOKEN is ignored on Cloud Run; using this service\'s own identity token');
  }
  if (process.env.NODE_ENV !== 'production') return null;
  try {
    const { GoogleAuth } = require('google-auth-library');
    const url = baseUrl();
    const client = await new GoogleAuth().getIdTokenClient(url);
    const h = await client.getRequestHeaders(url);
    return h.Authorization;
  } catch (e) {
    console.warn('[OIDC/Permify] token fetch failed:', e.message);
    return null;
  }
}

async function _post(path, body) {
  const url = `${baseUrl()}/v1/tenants/${tenant()}${path}`;
  const token = await _getToken();
  const h = { 'Content-Type': 'application/json' };
  if (token) h['Authorization'] = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
  const resp = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Permify ${path} → ${resp.status}: ${text}`);
  }
  return resp.json();
}

/** Write ONE shared_viewer tuple on the root node. */
async function shareNodeWithUser(nodeId, targetSub, expiresAt = null) {
  const tuple = {
    entity:   { type: 'node', id: nodeId },
    relation: 'shared_viewer',
    subject:  { type: 'user', id: targetSub },
  };
  // Expiry is NOT stored in Permify (D-40): `required_conditions` was an OpenFGA-style field Permify ignored. Expiry
  // lives in Cloud SQL and is enforced by utils/share_expiry.js (sweep) until Permify conditions (design step 4).
  void expiresAt;
  return _post('/relationships/write', { metadata: { schema_version: '' }, tuples: [tuple] });
}

/**
 * Make a node visible to every member of the tenant org: ONE tenant_viewer tuple (subject org#member),
 * exactly as permify_utils.make_tenant_wide writes it. Replaces the OpenFGA write the Share dialog's
 * "whole organization" toggle used until 2026-10-21 (OpenFGA decommission, S2-37), which nothing read.
 */
async function makeNodeTenantWide(nodeId, tenantOrgId) {
  return _post('/relationships/write', { metadata: { schema_version: '' }, tuples: [{
    entity:   { type: 'node', id: nodeId },
    relation: 'tenant_viewer',
    subject:  { type: 'org', id: tenantOrgId, relation: 'member' },
  }] });
}

/**
 * Delete filters (S2-39, proven against Permify v1.7.1 on 2026-10-23):
 * /relationships/delete takes ONE `filter` whose entity/subject use `ids` LISTS. Permify silently
 * ignores unknown keys, so a singular `id` widens the delete to every tuple of that type (removing
 * one group member removed them all). /data/delete with `{tuples}` is rejected (400). Build every
 * delete with exactTupleFilter(), which refuses a missing id instead of widening.
 */
function exactTupleFilter(entityType, entityId, relation, subject) {
  if (!entityId || !relation || !subject || !subject.type || !subject.id) {
    throw new Error(`refusing an unscoped Permify delete (${entityType}:${entityId}#${relation})`);
  }
  const subjectFilter = { type: subject.type, ids: [String(subject.id)] };
  if (subject.relation) subjectFilter.relation = subject.relation;
  return { entity: { type: entityType, ids: [String(entityId)] }, relation, subject: subjectFilter };
}

/**
 * Permify subject for a share audience member (role_assignments row). Users are stored as the
 * bare Clerk id (`user_…`); before S2-39 that bare id was passed to a parser expecting "user:…",
 * which threw, and the throw was swallowed.
 */
function audienceSubject(assigneeType, assigneeId) {
  return assigneeType === 'group'
    ? { type: 'group', id: assigneeId, relation: 'member' }
    : { type: 'user', id: assigneeId };
}

/** Delete ONE access tuple on a node (revoke). Never delete parent tuples. Throws on failure. */
async function revokeNodeAccess(nodeId, subject, relation = 'shared_viewer') {
  return _post('/relationships/delete', { filter: exactTupleFilter('node', nodeId, relation, subject) });
}

/** Undo makeNodeTenantWide: remove the node's tenant_viewer tuple for the org (S2-40). */
async function removeNodeTenantWide(nodeId, tenantOrgId) {
  return revokeNodeAccess(nodeId, { type: 'org', id: tenantOrgId, relation: 'member' }, 'tenant_viewer');
}

/** Write is_private=true attribute on a node. */
async function writePrivacyAttribute(nodeId, isPrivate) {
  if (isPrivate) {
    return _post('/data', {
      metadata:   { schema_version: '' },
      tuples:     [],
      attributes: [{
        entity:    { type: 'node', id: nodeId },
        attribute: 'is_private',
        value:     { '@type': 'type.googleapis.com/base.v1.BooleanValue', data: true },
      }],
    });
  } else {
    // tuple_filter {} matches no tuples but is required; attribute_filter needs `ids` + `attributes`.
    if (!nodeId) throw new Error('refusing an unscoped Permify attribute delete');
    return _post('/data/delete', {
      tuple_filter:     {},
      attribute_filter: { entity: { type: 'node', ids: [String(nodeId)] }, attributes: ['is_private'] },
    });
  }
}

// Principal ids are bare Clerk subs (users) or "share_link:<link_id>" (unified shares phase 1, 2026-10-29).
// Mirrors permify_utils.subject_for_principal; gateway-assigned only (x-user-id, AP-23).
const SHARE_LINK_PREFIX = 'share_link:';
function subjectForPrincipal(principalId) {
  const id = String(principalId || '');
  return id.startsWith(SHARE_LINK_PREFIX)
    ? { type: 'share_link', id: id.slice(SHARE_LINK_PREFIX.length) }
    : { type: 'user', id };
}

/** Give a share link view access to one root node (one shared_viewer tuple). */
async function shareNodeWithLink(nodeId, linkId) {
  return _post('/relationships/write', { metadata: { schema_version: '' }, tuples: [{
    entity:   { type: 'node', id: nodeId },
    relation: 'shared_viewer',
    subject:  { type: 'share_link', id: linkId },
  }] });
}

/** Remove a share link's access to one root node (exact delete, AP-28). Throws on failure. */
async function revokeNodeLink(nodeId, linkId) {
  return revokeNodeAccess(nodeId, { type: 'share_link', id: linkId });
}

/** Check if a user has a specific permission on a node. */
async function checkPermission(nodeId, userId, permission = 'can_view') {
  if (!configured()) return false;
  const data = await _post('/permissions/check', {
    metadata:   { depth: maxDepth(), schema_version: '', snap_token: '' },
    entity:     { type: 'node', id: nodeId },
    permission,
    subject:    subjectForPrincipal(userId),
    context:    { tuples: [], attributes: [], data: {} },
  });
  return data.can === 'CHECK_RESULT_ALLOWED';
}

/** Return all node UUIDs visible to a user (LookupEntity with depth traversal). */
async function listViewableNodeIds(userId) {
  if (!configured()) return null;
  const body = {
    metadata:    { depth: maxDepth(), schema_version: '', snap_token: '' },
    entity_type: 'node',
    permission:  'can_view',
    subject:     subjectForPrincipal(userId),
    context:     { tuples: [], attributes: [], data: {} },
  };
  let data;
  try {
    data = await _post('/permissions/lookup-entity', body);
  } catch (e) {
    if (!String(e.message).includes(DEPTH_NOT_ENOUGH)) throw e;
    console.warn(`[PERMIFY_DEPTH] lookup hit depth ${maxDepth()}; retrying once`);   // S2-104
    data = await _post('/permissions/lookup-entity', body);
  }
  return data.entity_ids || [];
}

/** Return all relationship tuples for a node. */
async function listNodeAccess(nodeId, relation = '') {
  if (!configured()) return [];
  if (!nodeId) throw new Error('refusing an unscoped node read');
  const out = [];
  let token = '';
  do {   // every page (a node shared widely has more than one)
    const data = await _post('/data/relationships/read', {
      metadata:          { schema_version: '', snap_token: '' },
      filter:            { entity: { type: 'node', ids: [nodeId] }, relation },
      page_size:         100,
      continuous_token:  token,
    });
    for (const t of data.tuples || []) {
      if (t.entity && t.entity.id === String(nodeId)) out.push({ subject: t.subject, relation: t.relation, entity: t.entity });
    }
    token = data.continuous_token || '';
  } while (token);
  return out;
}

const ANCESTOR_DEPTH_EXCEEDED = 'ANCESTOR_DEPTH_EXCEEDED';   // err.code; mapped to a 409 in config/user_errors.json
const MAX_ANCESTOR_DEPTH = 12;   // parent chains are short (item > document > part); the cap stops a cycle
/**
 * Ancestors of a node through the Permify `parent` tuples written at ingestion (nearest first). A grant on an
 * ancestor gives access to this node by inheritance, so access changes on the node affect those audiences too.
 * Throws if Permify cannot be read (callers must not assume "no ancestors"), and throws code ANCESTOR_DEPTH_EXCEEDED when a
 * parent exists beyond maxDepth (an incomplete audience is never returned).
 */
async function listNodeAncestors(nodeId, maxDepth = MAX_ANCESTOR_DEPTH, read = listNodeAccess) {
  const seen = new Set([String(nodeId)]);
  const out = [];
  let frontier = [String(nodeId)];
  for (let d = 0; frontier.length; d++) {
    const next = [];
    for (const id of frontier) {
      for (const t of await read(id, 'parent')) {
        const pid = t.relation === 'parent' && t.subject && t.subject.type === 'node' ? String(t.subject.id) : null;
        if (pid && !seen.has(pid)) { seen.add(pid); next.push(pid); }
      }
    }
    // The level beyond the cap was read; if it has parents the audience would be incomplete: fail, change nothing.
    if (d >= maxDepth && next.length) throw Object.assign(new Error(`ancestor chain of node ${nodeId} is deeper than ${maxDepth}; refusing an incomplete audience`), { code: ANCESTOR_DEPTH_EXCEEDED });
    if (d >= maxDepth) break;
    out.push(...next);
    frontier = next;
  }
  return out;
}

/** Write ONE shared_viewer tuple on a node for a group (group#member pattern). */
async function shareNodeWithGroup(nodeId, groupId, expiresAt = null) {
  const tuple = {
    entity:   { type: 'node', id: nodeId },
    relation: 'shared_viewer',
    subject:  { type: 'group', id: groupId, relation: 'member' },
  };
  // Expiry is NOT stored in Permify (D-40): `required_conditions` was an OpenFGA-style field Permify ignored. Expiry
  // lives in Cloud SQL and is enforced by utils/share_expiry.js (sweep) until Permify conditions (design step 4).
  void expiresAt;
  return _post('/relationships/write', { metadata: { schema_version: '' }, tuples: [tuple] });
}

/** Add a user to a group in Permify (group:groupId#member @user:userSub). */
async function addGroupMember(groupId, userSub) {
  return _post('/relationships/write', {
    metadata: { schema_version: '' },
    tuples: [{
      entity:   { type: 'group', id: groupId },
      relation: 'member',
      subject:  { type: 'user', id: userSub },
    }],
  });
}

/** Remove a user from a group in Permify. */
async function removeGroupMember(groupId, userSub) {
  return _post('/relationships/delete', {
    filter: exactTupleFilter('group', groupId, 'member', { type: 'user', id: userSub }),
  });
}

/**
 * Organization membership tuples (org:<orgId>#member|admin @user). Written ONLY by
 * utils/org_membership_sync.js, which derives them from Clerk (S2-46, 2026-10-28).
 */
async function writeOrgRelation(orgId, relation, userId) {
  return _post('/relationships/write', {
    metadata: { schema_version: '' },
    tuples: [{ entity: { type: 'org', id: orgId }, relation, subject: { type: 'user', id: userId } }],
  });
}

async function deleteOrgRelation(orgId, relation, userId) {
  return _post('/relationships/delete', {
    filter: exactTupleFilter('org', orgId, relation, { type: 'user', id: userId }),
  });
}

/** Every org#member / org#admin tuple of one org, as [{ relation, userId }]. Pages through. */
async function listOrgRelations(orgId) {
  if (!orgId) throw new Error('refusing an unscoped org relationship read');
  const out = [];
  let token = '';
  do {
    const data = await _post('/data/relationships/read', {
      metadata:         { schema_version: '', snap_token: '' },
      filter:           { entity: { type: 'org', ids: [String(orgId)] }, relation: '' },
      page_size:        100,
      continuous_token: token,
    });
    for (const t of data.tuples || []) {
      if (t.subject && t.subject.type === 'user') out.push({ relation: t.relation, userId: t.subject.id });
    }
    token = data.continuous_token || '';
  } while (token);
  return out;
}

/**
 * Every tuple naming one user as its subject, for the given entity types (offboarding, S2-50). Pages through.
 * Returns [{ entityType, entityId, relation }]. Read-only.
 */
async function listSubjectTuples(userId, entityTypes) {
  if (!userId) throw new Error('refusing an unscoped subject read');
  const out = [];
  for (const type of entityTypes) {
    let token = '';
    do {
      const data = await _post('/data/relationships/read', {
        metadata:         { schema_version: '', snap_token: '' },
        filter:           { entity: { type, ids: [] }, relation: '', subject: { type: 'user', ids: [String(userId)], relation: '' } },
        page_size:        100,
        continuous_token: token,
      });
      for (const t of data.tuples || []) {
        if (t.subject && t.subject.type === 'user' && t.subject.id === String(userId) && !t.subject.relation) {
          out.push({ entityType: t.entity.type, entityId: t.entity.id, relation: t.relation });
        }
      }
      token = data.continuous_token || '';
    } while (token);
  }
  return out;
}

/** Delete ONE tuple whose subject is a user (exact filter, AP-28). Throws on failure. */
async function deleteUserTuple(entityType, entityId, relation, userId) {
  return _post('/relationships/delete', { filter: exactTupleFilter(entityType, entityId, relation, { type: 'user', id: userId }) });
}

/** Delete ONE tuple on a node for any subject (as read by listNodeAccess), exact filter (AP-28). Used when a node is
 *  deleted (S2-50 §3b). The subject must carry type and id; a subject relation (group#member) is kept. Throws. */
async function deleteTuple(entityType, entityId, relation, subject) {
  const s = subject || {};
  return _post('/relationships/delete', { filter: exactTupleFilter(entityType, entityId, relation,
    { type: s.type, id: s.id, ...(s.relation ? { relation: s.relation } : {}) }) });
}

/** Write ONE tuple, any entity type (authorization outbox relay, D-40 §3.2). Idempotent in Permify. */
async function writeTuple(entityType, entityId, relation, subject) {
  const s = subject || {};
  if (!entityType || !entityId || !relation || !s.type || !s.id) throw new Error('refusing an incomplete Permify write');
  return _post('/relationships/write', { metadata: { schema_version: '' }, tuples: [{
    entity: { type: entityType, id: String(entityId) }, relation,
    subject: { type: s.type, id: String(s.id), ...(s.relation ? { relation: s.relation } : {}) },
  }] });
}

/** Make a user the owner of a node (node#owner @user). Used when content is transferred (S2-50). */
async function writeNodeOwner(nodeId, userId) {
  if (!nodeId || !userId) throw new Error('refusing an owner write without node and user');
  return _post('/relationships/write', { metadata: { schema_version: '' }, tuples: [{
    entity: { type: 'node', id: String(nodeId) }, relation: 'owner', subject: { type: 'user', id: String(userId) },
  }] });
}

module.exports = {
  PERMIFY_LOOKUP_DEPTH,
  writeTuple,
  configured,
  deleteTuple,
  listSubjectTuples,
  deleteUserTuple,
  writeNodeOwner,
  writeOrgRelation,
  deleteOrgRelation,
  listOrgRelations,
  makeNodeTenantWide,
  removeNodeTenantWide,
  audienceSubject,
  exactTupleFilter,
  shareNodeWithUser,
  shareNodeWithGroup,
  addGroupMember,
  removeGroupMember,
  revokeNodeAccess,
  writePrivacyAttribute,
  checkPermission,
  listViewableNodeIds,
  listNodeAccess,
  listNodeAncestors,
  MAX_ANCESTOR_DEPTH,
  ANCESTOR_DEPTH_EXCEEDED,
  subjectForPrincipal,
  shareNodeWithLink,
  revokeNodeLink,
};
