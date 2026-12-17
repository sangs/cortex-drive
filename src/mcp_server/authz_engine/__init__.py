"""Authorization engine adapter (Python): the ONLY module MCP, Bento, the worker, ingestion and scripts use to read or write
authorization data (guard test: tests/mcp_server/test_authz_engine.py). Design: documents/security/spicedb-migration-design-2026-12-16.md section 5.

AUTHZ_ENGINE_MODE (authz_engine.json "modes"):
  permify  (default) Permify answers reads and writes; behaviour is the pre-migration behaviour (P3).
  spicedb  SpiceDB only (typed gRPC, ZedTokens). Tests and local runs until P4+.
  dual_write | shadow_read | spicedb_primary are reserved for P4-P7 and refused loudly.
An unknown mode raises AUTHZ_BAD_MODE; nothing falls back silently. Same API shape as cortex-gateway/utils/authz_engine.
"""
import os
from typing import Optional

from . import errors
from .builders import principal_for, principal_for as subject_for_principal  # noqa: F401
from .config import CFG
from .errors import AuthzError

_override = None   # tests: a fake backend
_spicedb = None


def mode(env=None) -> str:
    env = os.environ if env is None else env
    m = env.get(CFG["env"]["mode"]) or CFG["modes"]["default"]
    if m in CFG["modes"]["implemented"]:
        return m
    if m in CFG["modes"]["reserved"]:
        raise AuthzError(errors.BAD_MODE, f'{CFG["env"]["mode"]}={m} is reserved for a later migration phase')
    raise AuthzError(errors.BAD_MODE, f'{CFG["env"]["mode"]}={m} is not one of {", ".join(CFG["modes"]["implemented"])}')


_shared_store = False
_init_error = None   # init_from_env could not build the store; raised by _engine() on first use


def init(redis) -> None:
    """Wire the shared redis.asyncio client so ZedTokens are shared fleet-wide. Call once at startup (SSE, Bento, worker, scripts
    that write). Required in spicedb mode: a per-process store would let one instance read older than another's write."""
    global _spicedb, _shared_store, _init_error
    if redis is None:
        raise AuthzError(errors.NOT_CONFIGURED, "init() needs the shared Redis client")
    from .token_store import TokenStore, wrap_redis
    from .spicedb import SpiceDB
    _spicedb = SpiceDB(token_store=TokenStore(wrap_redis(redis)))
    _shared_store = True
    _init_error = None


def init_from_env() -> None:
    """Scripts and the ingestion engine: in spicedb mode build the shared store from REDIS_URL (required: no localhost default).
    A no-op in permify mode and when init() already ran. A missing REDIS_URL does NOT raise here: the error is DEFERRED to the first engine
    use (same in the JS port, utils/authz_engine initFromEnv), so a script that never touches the engine still starts and one that does
    fails loudly at that point."""
    global _init_error
    if _shared_store or mode() != "spicedb":
        return
    rc = CFG["redis_client"]
    url = os.environ.get(rc["url_env"])
    if not url:
        _init_error = AuthzError(errors.NOT_CONFIGURED, f'spicedb mode needs {rc["url_env"]} for the shared ZedToken store')
        return
    import redis
    from .token_store import _redis_options
    init(redis.Redis.from_url(url, **_redis_options()))


def _engine():
    global _spicedb
    if _override is not None:
        return _override
    if mode() == "spicedb":
        if _init_error is not None:
            raise _init_error
        if _spicedb is None:
            if os.environ.get(CFG["env"]["local_token_store"]) != "1":
                raise AuthzError(errors.NOT_CONFIGURED, f'spicedb mode needs authz_engine.init(redis) at startup (or {CFG["env"]["local_token_store"]}=1 for local runs and tests)')
            managed = [n for n in CFG["managed_runtime_env"] if os.environ.get(n)]
            if managed:   # a per-process store on Cloud Run would let one instance read older than another's write (AP-31)
                raise AuthzError(errors.NOT_CONFIGURED, f'{CFG["env"]["local_token_store"]}=1 is refused on a managed runtime ({"/".join(managed)} is set)')
            from .spicedb import SpiceDB
            _spicedb = SpiceDB()
        return _spicedb
    from . import permify
    return permify


def _use_backend(b) -> None:
    """Tests only: replace the active backend with a fake (None restores)."""
    global _override
    _override = b


def configured() -> bool:
    """Env-only check (never builds an engine): is the active mode's endpoint set?"""
    if _override is not None:
        return _override.configured() if hasattr(_override, "configured") else _override._configured()
    return bool(os.environ.get(CFG["env"]["spicedb_endpoint" if mode() == "spicedb" else "permify_url"]))


_configured = configured   # legacy name used by scripts


def _legacy_or_new(name_new: str, name_legacy: str):
    e = _engine()
    fn = getattr(e, name_new, None) or getattr(e, name_legacy, None)
    if fn is None:
        raise AuthzError(errors.NOT_CONFIGURED, f"{name_new} is not available in mode {mode()}")
    return fn


async def register_node_owner(node_id: str, owner_user_id: str) -> None:
    if not configured():
        return
    e = _engine()
    await (e.write_owner(node_id, owner_user_id) if hasattr(e, "write_owner") else e.register_node_owner(node_id, owner_user_id))


async def make_tenant_wide(node_id: str, tenant_org_id: str) -> None:
    if not configured():
        return
    e = _engine()
    await (e.set_tenant_tier(node_id, tenant_org_id, True) if hasattr(e, "set_tenant_tier") else e.make_tenant_wide(node_id, tenant_org_id))


async def write_parent_tuple(child_node_id: str, parent_node_id: str) -> None:
    if not configured():
        return
    e = _engine()
    await (e.write_parent(child_node_id, parent_node_id) if hasattr(e, "write_parent") else e.write_parent_tuple(child_node_id, parent_node_id))


async def write_privacy_attribute(node_id: str, is_private: bool) -> None:
    if not configured():
        return
    e = _engine()
    await (e.set_locked(node_id, is_private) if hasattr(e, "set_locked") else e.write_privacy_attribute(node_id, is_private))


async def list_viewable_node_ids(user_id: str, token: Optional[str] = None) -> Optional[list[str]]:
    """Node ids a principal may view, or None when the engine is not configured or the call fails (callers fall back to
    tenant mode, as before). `token` is the gateway's x-authz-token: one request is judged at one ZedToken end to end."""
    if not configured():
        return None
    e = _engine()
    if hasattr(e, "list_viewable_node_ids") and mode() == "spicedb":
        import logging
        try:
            return await e.list_viewable_node_ids(user_id, token=token)
        except Exception as exc:  # non-fatal for callers: the access decision itself fails closed upstream (D-16)
            logging.getLogger(__name__).warning("[AUTHZ] list_viewable_node_ids failed (non-fatal): %s", exc)
            return None
    return await e.list_viewable_node_ids(user_id)


lookup_viewable = list_viewable_node_ids


async def list_node_access(node_id: str) -> list[dict]:
    return await _engine().list_node_access(node_id)


async def check_permission(node_id: str, principal, permission: str = "can_view", token: Optional[str] = None) -> bool:
    e = _engine()
    if not hasattr(e, "check_permission"):
        raise AuthzError(errors.NOT_CONFIGURED, f"check_permission is not available in mode {mode()}")
    return await e.check_permission(node_id, principal, permission, token=token)


async def register_nodes(owner_id: str, node_ids: list[str], org_wide_ids=(), tenant_org_id: str = "",
                         parent_edges=(), locked_ids=()) -> dict:
    """Ingestion registration of new nodes: owner, optional organization tier, parent tuples, lock. spicedb mode sends ONE
    batched WriteRelationships (one ZedToken recorded, design section 5); permify mode keeps the per-tuple calls. Returns counts."""
    counts = {"nodes": len(node_ids), "parents": len(parent_edges), "locked": len(locked_ids)}
    if not configured():
        return counts
    e = _engine()
    if hasattr(e, "apply") and mode() == "spicedb":
        from . import builders as B
        specs = []
        for nid in node_ids:
            specs.append({"resource": {"type": "node", "id": nid}, "relation": "owner", "subject": {"type": "user", "id": owner_id}})
            if nid in set(org_wide_ids):
                specs.append({"resource": {"type": "node", "id": nid}, "relation": "tenant_viewer",
                              "subject": {"type": "org", "id": tenant_org_id, "relation": "member"}})
        for parent_id, child_id in parent_edges:
            specs.append({"resource": {"type": "node", "id": child_id}, "relation": "parent", "subject": {"type": "node", "id": parent_id}})
        for nid in locked_ids:
            specs.extend(B.lock_specs(str(nid)))
        await e.apply(writes=specs)
        return counts
    org_wide = set(org_wide_ids)
    for nid in node_ids:
        await register_node_owner(nid, owner_id)
        if nid in org_wide:
            await make_tenant_wide(nid, tenant_org_id)
    for parent_id, child_id in parent_edges:
        await write_parent_tuple(child_node_id=child_id, parent_node_id=parent_id)
    for nid in locked_ids:
        await write_privacy_attribute(node_id=nid, is_private=True)
    return counts
