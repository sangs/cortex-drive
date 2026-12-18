'use strict';
/**
 * The ONLY place a relationship is constructed (design section 7). Writes and deletes are full, exact relationships
 * (resource type+id, relation, subject type+id[+relation]); there is no filter form, so a misspelled field cannot widen
 * a delete (the SpiceDB trial and Permify S2-39 both silently ignored an unknown filter field and deleted everything).
 * Everything is validated against config/authz_engine.json and refused loudly, never normalised.
 * Relation names here are LOGICAL (the legacy names); spicedb.js maps aliases (tenant_viewer -> org_viewer).
 */
const cfg = require('../../config/authz_engine.json');
const { AuthzError, CODES } = require('./errors');

const ID_RE = new RegExp(cfg.id_pattern);
const SPEC_KEYS = new Set(['resource', 'relation', 'subject', 'expiresAt']);
const REF_KEYS = new Set(['type', 'id']);
const SUBJECT_KEYS = new Set(['type', 'id', 'relation']);

function _onlyKeys(obj, allowed, what) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) throw new AuthzError(CODES.BAD_RELATION, `unknown field "${k}" in ${what}`);
  }
}
function _id(value, what, { wildcardOk = false, checkIds = true } = {}) {
  const s = value === undefined || value === null ? '' : String(value);
  if (!s) throw new AuthzError(CODES.UNSCOPED_DELETE, `missing ${what} id`);
  if (s === cfg.wildcard_id) {
    if (!wildcardOk) throw new AuthzError(CODES.BAD_ID, `wildcard not allowed for ${what}`);
    return s;
  }
  if (checkIds && !ID_RE.test(s)) throw new AuthzError(CODES.BAD_ID, `${what} id "${s.slice(0, 40)}" does not match ${cfg.id_pattern}`);
  return s;
}
function _descriptor(subject) {
  const wild = subject.id === cfg.wildcard_id;
  return wild ? `${subject.type}:*` : subject.relation ? `${subject.type}#${subject.relation}` : subject.type;
}

/** Relations of a resource type; with `legacy` the Permify-only relations are merged PER TYPE into the shared ones. */
function relationsOf(type, legacy) {
  const base = cfg.relations[type];
  const extra = legacy ? cfg.legacy_permify.relations[type] : undefined;
  if (!base && !extra) return undefined;
  // A legacy entry ADDS subject types to a shared relation (node#shared_viewer @agent); it never replaces the shared list.
  const merged = { ...(base || {}) };
  for (const [rel, subs] of Object.entries(extra || {})) merged[rel] = [...new Set([...(merged[rel] || []), ...subs])];
  return merged;
}

/** Validate and normalise one relationship spec. `expiresAt` is allowed on writes only. */
function relationship(spec, { forDelete = false, checkIds = true, legacy = false } = {}) {
  if (!spec || typeof spec !== 'object') throw new AuthzError(CODES.BAD_RELATION, 'relationship spec is required');
  _onlyKeys(spec, SPEC_KEYS, 'relationship');
  const { resource, relation, subject } = spec;
  if (!resource || typeof resource !== 'object') throw new AuthzError(forDelete ? CODES.UNSCOPED_DELETE : CODES.BAD_RELATION, 'missing resource');
  if (!subject || typeof subject !== 'object') throw new AuthzError(forDelete ? CODES.UNSCOPED_DELETE : CODES.BAD_SUBJECT, 'missing subject');
  _onlyKeys(resource, REF_KEYS, 'resource');
  _onlyKeys(subject, SUBJECT_KEYS, 'subject');
  if (!relation) throw new AuthzError(forDelete ? CODES.UNSCOPED_DELETE : CODES.BAD_RELATION, 'missing relation');
  const allowed = relationsOf(resource.type, legacy);
  if (!allowed) throw new AuthzError(CODES.BAD_RELATION, `unknown resource type "${resource.type}"`);
  const subjectTypes = allowed[relation];
  if (!subjectTypes) throw new AuthzError(CODES.BAD_RELATION, `unknown relation ${resource.type}#${relation}`);
  const wildcardOk = cfg.wildcard_relations.includes(relation);
  const out = {
    resource: { type: resource.type, id: _id(resource.id, `${resource.type}`, { checkIds }) },
    relation,
    subject: { type: subject.type, id: _id(subject.id, `subject ${subject.type}`, { wildcardOk, checkIds }) },
  };
  if (subject.relation) out.subject.relation = String(subject.relation);
  const desc = _descriptor(out.subject);
  if (!subjectTypes.includes(desc)) throw new AuthzError(CODES.BAD_SUBJECT, `${resource.type}#${relation} does not accept subject ${desc}`);
  if (spec.expiresAt !== undefined && spec.expiresAt !== null) {
    if (forDelete) throw new AuthzError(CODES.BAD_RELATION, 'a delete is exact and carries no expiry');
    if (!cfg.expirable_relations.includes(relation)) throw new AuthzError(CODES.BAD_RELATION, `${relation} does not accept an expiry`);
    const d = new Date(spec.expiresAt);
    if (Number.isNaN(d.getTime())) throw new AuthzError(CODES.BAD_RELATION, 'expiresAt is not a date');
    out.expiresAt = d;
  }
  return out;
}

const writeSpec = (spec) => relationship(spec);
const deleteSpec = (spec, opts = {}) => relationship(spec, { forDelete: true, ...opts });

/** The lock is a unit: one wildcard tuple per principal type, written or deleted together (AP-31 pairing). */
function lockSpecs(nodeId) {
  return cfg.lock.principal_types.map((type) => ({
    resource: { type: 'node', id: nodeId }, relation: cfg.lock.relation, subject: { type, id: cfg.wildcard_id },
  }));
}

function chunk(list, size = cfg.write_batch_max) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Logical relation -> engine relation, and back (config aliases; identity when none). */
const toEngineRelation = (rel) => cfg.relation_aliases[rel] || rel;
const fromEngineRelation = (rel) => Object.keys(cfg.relation_aliases).find((k) => cfg.relation_aliases[k] === rel) || rel;
const toEnginePermission = (perm) => {
  if (!cfg.permissions[perm]) throw new AuthzError(CODES.BAD_RELATION, `unknown permission "${perm}"`);
  return cfg.permissions[perm];
};

/** Validate an id used in a READ or check before it is sent (same pattern as writes); throws AUTHZ_BAD_ID, never normalises. */
function validateId(value, what = 'id') { return _id(value, what); }

/** Resource types whose relations accept a user subject (what offboarding scans), derived from the config. */
function subjectEntityTypes({ legacy = false } = {}) {
  const types = legacy ? [...new Set([...Object.keys(cfg.relations), ...Object.keys(cfg.legacy_permify.relations)])] : Object.keys(cfg.relations);
  return types.filter((t) => Object.values(relationsOf(t, legacy)).some((subs) => subs.includes('user')));
}

/** Generic writes may not touch wildcard relations: only the lock builder and the area-1b tier writer may (AUTHZ_BAD_RELATION). */
function assertNotWildcardRelation(relation) {
  if (cfg.wildcard_relations.includes(relation)) throw new AuthzError(CODES.BAD_RELATION, `${relation} is written only by its dedicated builder`);
}

/** Gateway-assigned principal id -> subject: bare Clerk sub = user, "share_link:<id>" = share link (AP-23, AP-27 stay in identity.js). */
function principalFor(principalId) {
  if (principalId && typeof principalId === 'object') return principalId;
  const id = String(principalId || '');
  for (const [type, prefix] of Object.entries(cfg.principal_prefixes)) {
    if (id.startsWith(prefix)) return { type, id: id.slice(prefix.length) };
  }
  return { type: 'user', id };
}

/** Subject for a share audience member (role_assignments row): users are bare Clerk ids, groups are group#member. */
function audienceSubject(assigneeType, assigneeId) {
  return assigneeType === 'group' ? { type: 'group', id: assigneeId, relation: 'member' } : { type: 'user', id: assigneeId };
}

module.exports = { validateId, subjectEntityTypes, assertNotWildcardRelation, principalFor, audienceSubject, relationship, writeSpec, deleteSpec, lockSpecs, chunk, toEngineRelation, fromEngineRelation, toEnginePermission, cfg };
