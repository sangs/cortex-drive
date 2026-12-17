"""SpiceDB backend over the typed gRPC client (authzed-py, Apache-2.0). Typed requests cannot express an unknown field.
Every write and delete is built by builders.py and sent as WriteRelationships (TOUCH / DELETE of the FULL relationship);
the filter API DeleteRelationships is never used (design section 7). ZedTokens as in token_store.py (design section 6).
`client` is injected in tests (fakes, no network). Mirrors cortex-gateway/utils/authz_engine/spicedb.js."""
import asyncio
import inspect
import logging
import os
import re
import threading
from typing import Optional


from . import builders as B
from . import errors as E
from .config import CFG
from .token_store import TokenStore

_ENV = CFG["env"]
_LOCK_REL = CFG["lock"]["relation"]
_log = logging.getLogger(__name__)


def _v1():
    from authzed.api import v1  # lazy: permify mode never loads gRPC
    return v1


def _make_client(v1, endpoint, creds):
    """(client, channel). authzed's AsyncClient does not expose its channel, so it is built here exactly as AsyncClient.__init__ does
    (authzed==1.25.0 pin): the channel is kept to be closed when its loop is gone."""
    import grpc
    channel = grpc.aio.secure_channel(endpoint, creds)
    client = v1.AsyncClient.__new__(v1.AsyncClient)
    client.init_stubs(channel)
    return client, channel


def _close_quietly(channel, loop) -> None:
    """Best effort: the channel's own loop has ended, so close() runs on the current loop and any failure is only logged; the descriptor is
    otherwise released when the channel is garbage collected."""
    try:
        res = channel.close() if channel is not None else None
        if inspect.iscoroutine(res):
            task = loop.create_task(res)
            task.add_done_callback(lambda t: t.cancelled() or t.exception())   # retrieve the exception: no 'never retrieved' noise
    except Exception as exc:  # noqa: BLE001
        _log.debug("closing the channel of an ended loop failed: %s", exc)


def host_of(endpoint: str) -> str:
    """One rule in both ports: `[v6]` or `[v6]:port` (brackets required for IPv6 with a port; a malformed bracket form is an AuthzError);
    any other value with two or more colons is a bare IPv6 address compared whole; otherwise `host` or `host:port`."""
    if endpoint.startswith("["):
        m = re.fullmatch(r"\[([^\]]+)\](?::\d+)?", endpoint)
        if not m:
            raise E.AuthzError(E.NOT_CONFIGURED, f'{_ENV["spicedb_endpoint"]} "{endpoint}" is not a valid [ipv6]:port endpoint')
        return m.group(1)
    return endpoint if endpoint.count(":") >= 2 else re.sub(r":\d+$", "", endpoint)


def connection_from_env(env=None) -> tuple[str, str, bool]:
    env = os.environ if env is None else env
    endpoint, key = env.get(_ENV["spicedb_endpoint"]), env.get(_ENV["spicedb_preshared_key"])
    if not endpoint:
        raise E.AuthzError(E.NOT_CONFIGURED, f'{_ENV["spicedb_endpoint"]} is not set')
    if not key:
        raise E.AuthzError(E.NOT_CONFIGURED, f'{_ENV["spicedb_preshared_key"]} is not set (a secret-manager value, never a default)')
    insecure = env.get(_ENV["spicedb_insecure"]) == "1"
    # Plaintext carries the preshared key: only to a loopback host (local tests), never to a network address by a stray env flag.
    host = host_of(endpoint)
    if insecure and host not in CFG["insecure_allowed_hosts"]:
        raise E.AuthzError(E.NOT_CONFIGURED, f'{_ENV["spicedb_insecure"]}=1 is allowed only for {", ".join(CFG["insecure_allowed_hosts"])} (got "{host}")')
    return endpoint, key, insecure


def _code_of(exc) -> Optional[int]:
    code = getattr(exc, "code", None)
    code = code() if callable(code) else code
    return code.value[0] if hasattr(code, "value") and isinstance(code.value, tuple) else code


def map_error(exc: Exception) -> Exception:
    if isinstance(exc, E.AuthzError):
        return exc
    code = _code_of(exc)
    if code in CFG["unavailable_grpc_codes"]:
        return E.AuthzError(E.UNAVAILABLE, f"engine unavailable ({exc})")
    # Only a refused REVISION is a token problem: a bare INVALID_ARGUMENT/FAILED_PRECONDITION can equally be a bad id or a schema
    # error, which must surface rather than silently degrade. SpiceDB sends no ErrorInfo reason for this case; the details decide.
    details = getattr(exc, "details", None)
    text = str((details() if callable(details) else details) or exc).lower()
    if code in CFG["consistency"]["invalid_token_grpc_codes"] and any(m in text for m in CFG["consistency"]["invalid_token_messages"]):
        return E.AuthzError(E.INVALID_TOKEN, str(exc))
    return exc


class _Deadlined:
    """Every RPC carries a deadline (config timeout_ms, shorter than the write lock TTL). Fakes without a timeout kwarg still work."""

    def __init__(self, client):
        self._c = client

    def __getattr__(self, name):
        fn = getattr(self._c, name)

        ms = CFG["stream_timeout_ms"] if name in CFG["stream_methods"] else CFG["timeout_ms"]

        def call(req):
            try:
                return fn(req, timeout=ms / 1000.0)
            except TypeError:
                return fn(req)
        return call


class SpiceDB:
    def __init__(self, client=None, token_store: Optional[TokenStore] = None, env=None):
        self._client = client
        self._guard = threading.Lock()
        self._by_loop = {}   # loop -> client; entries of closed loops are dropped when the next loop registers (bounded by LIVE loops)
        self.store = token_store or TokenStore()
        self._env = os.environ if env is None else env

    def configured(self) -> bool:
        return bool(self._client or self._env.get(_ENV["spicedb_endpoint"]))

    def _api(self):
        return _Deadlined(self._raw_api())

    def _raw_api(self):
        """A grpc.aio channel is bound to the event loop that first uses it (ingestion runs asyncio.run inside a worker thread, Bento builds a
        loop per call), so the client is cached PER running loop; an injected client (tests) is used as is. The client holds its loop, so a
        weak-keyed map would never release it: closed loops are pruned explicitly on the next registration, which bounds the map by the
        number of live loops (not by the number of calls)."""
        if self._client is not None:
            return self._client
        loop = asyncio.get_running_loop()
        with self._guard:
            client = self._by_loop.get(loop)
            if client is None:
                for dead in [l for l in self._by_loop if l.is_closed()]:
                    _close_quietly(self._by_loop.pop(dead)[1], loop)
                v1 = _v1()
                import grpcutil
                endpoint, key, insecure = connection_from_env(self._env)
                creds = grpcutil.insecure_bearer_token_credentials(key) if insecure else grpcutil.bearer_token_credentials(key)
                client = self._by_loop[loop] = _make_client(v1, endpoint, creds)
            return client[0]

    # --- typed objects ------------------------------------------------------------------------------------------------
    @staticmethod
    def _ref(t, i):
        return _v1().ObjectReference(object_type=t, object_id=str(i))

    def _subject(self, s):
        return _v1().SubjectReference(object=self._ref(s["type"], s["id"]), optional_relation=s.get("relation", ""))

    def _relationship(self, spec):
        v1 = _v1()
        rel = v1.Relationship(resource=self._ref(spec["resource"]["type"], spec["resource"]["id"]),
                              relation=B.to_engine_relation(spec["relation"]), subject=self._subject(spec["subject"]))
        if spec.get("expires_at"):
            rel.optional_expires_at.FromDatetime(spec["expires_at"])
        return rel

    @staticmethod
    def _full():
        v1 = _v1()
        return v1.Consistency(fully_consistent=True)

    @staticmethod
    def _at_least(token):
        v1 = _v1()
        return v1.Consistency(at_least_as_fresh=v1.ZedToken(token=token))

    async def _consistency(self, token: Optional[str] = None):
        """An explicit token (gateway's x-authz-token, one request judged at one token) wins; else the stored one."""
        if token:
            return self._at_least(token), True, False
        if await self.store.is_degraded():
            return self._full(), False, True
        t = await self.store.read()
        return (self._at_least(t), True, False) if t else (self._full(), False, False)

    async def _read(self, op, token: Optional[str] = None):
        c, fresh, degraded = await self._consistency(token)
        try:
            return await op(c, degraded)
        except Exception as exc:
            m = map_error(exc)
            if fresh and isinstance(m, E.AuthzError) and m.code == E.INVALID_TOKEN:
                await self.store.mark_degraded("engine refused the token")
                try:
                    return await op(self._full(), True)
                except Exception as exc2:
                    raise map_error(exc2) from exc2
            raise m from exc

    # --- writes ---------------------------------------------------------------------------------------------------------
    async def apply(self, writes=(), deletes=()):
        v1 = _v1()
        updates = [(v1.RelationshipUpdate.OPERATION_DELETE, B.delete_spec(s)) for s in deletes] + \
                  [(v1.RelationshipUpdate.OPERATION_TOUCH, B.write_spec(s)) for s in writes]
        if not updates:
            return None

        async def run(lock):
            last = None
            for batch in B.chunk(updates):
                await lock.renew()   # the lock outlives every call: TTL > deadline, renewed per batch
                try:
                    resp = await self._api().WriteRelationships(v1.WriteRelationshipsRequest(updates=[
                        v1.RelationshipUpdate(operation=op, relationship=self._relationship(spec)) for op, spec in batch]))
                except Exception as exc:
                    raise map_error(exc) from exc
                last = resp.written_at.token if resp.HasField("written_at") else None
                await lock.record(last)   # ownership checked atomically; never raises after the write
            return last

        async with self.store.write_lock() as lock:
            last = await run(lock)
        # The write is applied, but a token older than it may still sit in Redis and could not be removed (Redis unreachable): other instances
        # could read at the old revision. Report it so the caller retries (writes and deletes are idempotent) and the alert fires; never silent (AP-31).
        if self.store.has_owed_stale_delete():
            _log.error("[AUTHZ-TOKEN] ALERT write applied but its consistency token could not be stored and the stale token could not be removed")
            raise E.AuthzError(E.TOKEN_UNSYNCED, "the write was applied but the consistency token store is unreachable; retry is idempotent")
        return last

    async def _pages(self, fetch):
        out, cursor = [], None
        while True:
            page = await fetch(cursor, CFG["page_size"])
            if not page:
                return out
            out.extend(page)
            cursor = page[-1].after_result_cursor
            if not cursor or not cursor.token:
                raise E.AuthzError(E.PAGE_INCOMPLETE, "engine returned a full page without a cursor")

    @staticmethod
    def _from_rel(r) -> dict:
        d = {"entity": {"type": r.resource.object_type, "id": r.resource.object_id},
             "relation": B.from_engine_relation(r.relation),
             "subject": {"type": r.subject.object.object_type, "id": r.subject.object.object_id}}
        if r.subject.optional_relation:
            d["subject"]["relation"] = r.subject.optional_relation
        return d

    async def read_relationships(self, resource_type, resource_id="", relation="", subject_type="", subject_id="", token=None) -> list[dict]:
        if not resource_type:
            raise E.AuthzError(E.UNSCOPED_DELETE, "refusing an unscoped relationship read")
        for _v, _w in ((resource_id, "resource"), (subject_id, "subject")):
            if _v:
                B.validate_id(_v, _w)
        v1 = _v1()

        async def op(c, _degraded=False):
            async def fetch(cursor, limit):
                kw = {"consistency": c, "optional_limit": limit, "relationship_filter": v1.RelationshipFilter(
                    resource_type=resource_type, optional_resource_id=str(resource_id or ""),
                    optional_relation=B.to_engine_relation(relation) if relation else "",
                    **({"optional_subject_filter": v1.SubjectFilter(subject_type=subject_type, optional_subject_id=str(subject_id or ""))} if subject_type else {}))}
                if cursor:
                    kw["optional_cursor"] = cursor
                return [r async for r in self._api().ReadRelationships(v1.ReadRelationshipsRequest(**kw))]
            return await self._pages(fetch)
        return [self._from_rel(r.relationship) for r in await self._read(op, token)]

    async def list_node_access(self, node_id: str) -> list[dict]:
        if not self.configured():
            return []
        if not node_id:
            raise E.AuthzError(E.UNSCOPED_DELETE, "refusing an unscoped node read")
        rows = await self.read_relationships("node", resource_id=node_id)
        return [t for t in rows if t["relation"] != _LOCK_REL]  # the lock is not a share row

    async def check_permission(self, node_id, principal, permission="can_view", token=None) -> bool:
        if not self.configured():
            return False
        B.validate_id(node_id, "node")
        B.validate_id(B.principal_for(principal)["id"], "principal")
        v1 = _v1()

        async def op(c, degraded=False):
            resp = await self._api().CheckPermission(v1.CheckPermissionRequest(
                consistency=c, resource=self._ref("node", node_id), permission=B.to_engine_permission(permission),
                subject=self._subject(B.principal_for(principal))))
            if resp.HasField("checked_at") and degraded and not token:   # never from an explicit x-authz-token
                await self.store.seed_while_degraded(resp.checked_at.token)
            return resp.permissionship == v1.CheckPermissionResponse.PERMISSIONSHIP_HAS_PERMISSION
        return await self._read(op, token)

    async def list_viewable_node_ids(self, principal, token=None) -> list[str]:
        B.validate_id(B.principal_for(principal)["id"], "principal")
        v1 = _v1()
        subject = self._subject(B.principal_for(principal))

        async def op(c, _degraded=False):
            async def fetch(cursor, limit):
                kw = {"consistency": c, "resource_object_type": "node", "permission": B.to_engine_permission("can_view"),
                      "subject": subject, "optional_limit": limit}
                if cursor:
                    kw["optional_cursor"] = cursor
                return [r async for r in self._api().LookupResources(v1.LookupResourcesRequest(**kw))]
            return await self._pages(fetch)
        return [r.resource_object_id for r in await self._read(op, token)]

    # --- domain writes -----------------------------------------------------------------------------------------------------
    @staticmethod
    def _spec(rtype, rid, relation, subject, expires_at=None):
        s = {"resource": {"type": rtype, "id": str(rid)}, "relation": relation, "subject": subject}
        if expires_at is not None:
            s["expires_at"] = expires_at
        return s

    async def write_owner(self, node_id, user_id):
        return await self.apply(writes=[self._spec("node", node_id, "owner", {"type": "user", "id": user_id})])

    async def write_parent(self, child, parent):
        return await self.apply(writes=[self._spec("node", child, "parent", {"type": "node", "id": parent})])

    async def set_tenant_tier(self, node_id, org_id, on=True):
        s = self._spec("node", node_id, "tenant_viewer", {"type": "org", "id": org_id, "relation": "member"})
        return await (self.apply(writes=[s]) if on else self.apply(deletes=[s]))

    async def set_locked(self, node_id, locked: bool):
        specs = B.lock_specs(str(node_id))
        return await (self.apply(writes=specs) if locked else self.apply(deletes=specs))
