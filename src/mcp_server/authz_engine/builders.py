"""The ONLY place a relationship is constructed (design section 7). Exact, validated, no filter form: a misspelled field
cannot widen a delete. Mirrors cortex-gateway/utils/authz_engine/builders.js; both read authz_engine.json.
Relation names are LOGICAL (legacy names); spicedb.py maps aliases (tenant_viewer -> org_viewer)."""
import re
from datetime import datetime, timezone
from typing import Optional

from . import errors as E
from .config import CFG

_ID_RE = re.compile(CFG["id_pattern"])
_SPEC_KEYS = {"resource", "relation", "subject", "expires_at"}
_REF_KEYS = {"type", "id"}
_SUBJECT_KEYS = {"type", "id", "relation"}
WILDCARD = CFG["wildcard_id"]


def _only(obj: dict, allowed: set, what: str) -> None:
    for k in obj:
        if k not in allowed:
            raise E.AuthzError(E.BAD_RELATION, f'unknown field "{k}" in {what}')


def _id(value, what: str, wildcard_ok: bool = False, check_ids: bool = True) -> str:
    s = "" if value is None else str(value)
    if not s:
        raise E.AuthzError(E.UNSCOPED_DELETE, f"missing {what} id")
    if s == WILDCARD:
        if not wildcard_ok:
            raise E.AuthzError(E.BAD_ID, f"wildcard not allowed for {what}")
        return s
    if check_ids and not _ID_RE.fullmatch(s):
        raise E.AuthzError(E.BAD_ID, f'{what} id "{s[:40]}" does not match {CFG["id_pattern"]}')
    return s


def _descriptor(subject: dict) -> str:
    if subject["id"] == WILDCARD:
        return f'{subject["type"]}:*'
    return f'{subject["type"]}#{subject["relation"]}' if subject.get("relation") else subject["type"]


def relations_of(type_, legacy: bool = False):
    """Relations of a resource type; with `legacy` the Permify-only relations are merged PER TYPE into the shared ones."""
    base = CFG["relations"].get(type_)
    extra = CFG["legacy_permify"]["relations"].get(type_) if legacy else None
    if not (base or extra):
        return None
    # A legacy entry ADDS subject types to a shared relation (node#shared_viewer @agent); it never replaces the shared list.
    merged = {k: list(v) for k, v in (base or {}).items()}
    for rel, subs in (extra or {}).items():
        merged[rel] = list(dict.fromkeys([*merged.get(rel, []), *subs]))
    return merged


def relationship(spec: dict, for_delete: bool = False, check_ids: bool = True, legacy: bool = False) -> dict:
    if not isinstance(spec, dict):
        raise E.AuthzError(E.BAD_RELATION, "relationship spec is required")
    _only(spec, _SPEC_KEYS, "relationship")
    resource, relation, subject = spec.get("resource"), spec.get("relation"), spec.get("subject")
    if not isinstance(resource, dict):
        raise E.AuthzError(E.UNSCOPED_DELETE if for_delete else E.BAD_RELATION, "missing resource")
    if not isinstance(subject, dict):
        raise E.AuthzError(E.UNSCOPED_DELETE if for_delete else E.BAD_SUBJECT, "missing subject")
    _only(resource, _REF_KEYS, "resource")
    _only(subject, _SUBJECT_KEYS, "subject")
    if not relation:
        raise E.AuthzError(E.UNSCOPED_DELETE if for_delete else E.BAD_RELATION, "missing relation")
    allowed = relations_of(resource.get("type"), legacy)
    if allowed is None:
        raise E.AuthzError(E.BAD_RELATION, f'unknown resource type "{resource.get("type")}"')
    subject_types = allowed.get(relation)
    if subject_types is None:
        raise E.AuthzError(E.BAD_RELATION, f'unknown relation {resource["type"]}#{relation}')
    wildcard_ok = relation in CFG["wildcard_relations"]
    out = {
        "resource": {"type": resource["type"], "id": _id(resource.get("id"), resource["type"], check_ids=check_ids)},
        "relation": relation,
        "subject": {"type": subject.get("type"), "id": _id(subject.get("id"), f'subject {subject.get("type")}', wildcard_ok, check_ids)},
    }
    if subject.get("relation"):
        out["subject"]["relation"] = str(subject["relation"])
    desc = _descriptor(out["subject"])
    if desc not in subject_types:
        raise E.AuthzError(E.BAD_SUBJECT, f'{resource["type"]}#{relation} does not accept subject {desc}')
    if spec.get("expires_at") is not None:
        if for_delete:
            raise E.AuthzError(E.BAD_RELATION, "a delete is exact and carries no expiry")
        if relation not in CFG["expirable_relations"]:
            raise E.AuthzError(E.BAD_RELATION, f"{relation} does not accept an expiry")
        out["expires_at"] = _to_datetime(spec["expires_at"])
    return out


def _to_datetime(v) -> datetime:
    if isinstance(v, datetime):
        return v if v.tzinfo else v.replace(tzinfo=timezone.utc)
    try:
        d = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except ValueError as exc:
        raise E.AuthzError(E.BAD_RELATION, "expires_at is not a date") from exc
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def validate_id(value, what: str = "id") -> str:
    """Validate an id used in a READ or check before it is sent (same pattern as writes); never normalises."""
    return _id(value, what)


def assert_not_wildcard_relation(relation: str) -> None:
    """Generic writers may not touch wildcard relations: only the lock builder and the area-1b tier writer may."""
    if relation in CFG["wildcard_relations"]:
        raise E.AuthzError(E.BAD_RELATION, f"{relation} is written only by its dedicated builder")


def write_spec(spec: dict, **kw) -> dict:
    return relationship(spec, **kw)


def delete_spec(spec: dict, check_ids: bool = True, legacy: bool = False) -> dict:
    return relationship(spec, for_delete=True, check_ids=check_ids, legacy=legacy)


def lock_specs(node_id: str) -> list[dict]:
    """The lock is a unit: one wildcard tuple per principal type, written or deleted together (AP-31 pairing)."""
    return [{"resource": {"type": "node", "id": node_id}, "relation": CFG["lock"]["relation"],
             "subject": {"type": t, "id": WILDCARD}} for t in CFG["lock"]["principal_types"]]


def chunk(items: list, size: Optional[int] = None) -> list[list]:
    size = size or CFG["write_batch_max"]
    return [items[i:i + size] for i in range(0, len(items), size)]


def to_engine_relation(rel: str) -> str:
    return CFG["relation_aliases"].get(rel, rel)


def from_engine_relation(rel: str) -> str:
    return next((k for k, v in CFG["relation_aliases"].items() if v == rel), rel)


def to_engine_permission(perm: str) -> str:
    if perm not in CFG["permissions"]:
        raise E.AuthzError(E.BAD_RELATION, f'unknown permission "{perm}"')
    return CFG["permissions"][perm]


def principal_for(principal_id) -> dict:
    """Gateway-assigned principal id -> subject: bare Clerk sub = user, "share_link:<id>" = share link (AP-23)."""
    if isinstance(principal_id, dict):
        return principal_id
    pid = str(principal_id or "")
    for typ, prefix in CFG["principal_prefixes"].items():
        if pid.startswith(prefix):
            return {"type": typ, "id": pid[len(prefix):]}
    return {"type": "user", "id": pid}
