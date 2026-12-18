"""Authorization adapter (Python), offline: builders, exact deletes (AP-28), SpiceDB backend over the typed client with a fake,
ZedTokens and degraded mode, mode switch, config mirror, guard (no direct engine calls outside the adapter).
The SpiceDB-backend tests need the `authzed` package (pinned in requirements-docker.txt) and are skipped with a clear message
when it is not installed. Design: documents/security/spicedb-migration-design-2026-12-16.md.

    .venv/bin/python -m unittest tests.mcp_server.test_authz_engine -v
"""
import asyncio
import json
import os
import re
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

import authz_engine as A  # noqa: E402
from authz_engine import builders as B, errors as E  # noqa: E402
from authz_engine.config import CFG  # noqa: E402
from authz_engine.token_store import MemoryRedis, TokenStore, token_key  # noqa: E402

try:
    from authzed.api import v1
    HAVE_AUTHZED = True
except Exception:  # pragma: no cover
    HAVE_AUTHZED = False

run = asyncio.run


def node(i):
    return {"type": "node", "id": i}


class BuildersTest(unittest.TestCase):
    def test_exact_delete_and_refusals(self):
        ok = B.delete_spec({"resource": node("n1"), "relation": "shared_viewer", "subject": {"type": "user", "id": "user_a"}})
        self.assertEqual(ok["subject"]["id"], "user_a")
        cases = [
            ({"resource": node("n1"), "relatoin": "shared_viewer", "subject": {"type": "user", "id": "u"}}, E.BAD_RELATION),  # the trial hazard
            ({"resource": node(""), "relation": "shared_viewer", "subject": {"type": "user", "id": "u"}}, E.UNSCOPED_DELETE),
            ({"resource": node("n1"), "relation": "", "subject": {"type": "user", "id": "u"}}, E.UNSCOPED_DELETE),
            ({"resource": node("n1"), "relation": "shared_viewer", "subject": {"type": "user", "id": ""}}, E.UNSCOPED_DELETE),
            ({"resource": node("n1"), "relation": "shared_viewer", "subject": {"type": "user", "id": "*"}}, E.BAD_ID),
            ({"resource": node("n1"), "relation": "shared_viewer", "subject": {"type": "agent", "id": "a"}}, E.BAD_SUBJECT),  # D-76
            ({"resource": node("n1"), "relation": "delegated_by", "subject": {"type": "user", "id": "u"}}, E.BAD_RELATION),
            ({"resource": node("bad id"), "relation": "owner", "subject": {"type": "user", "id": "u"}}, E.BAD_ID),
            ({"resource": node("n1"), "relation": "shared_viewer", "subject": {"type": "user", "id": "u"}, "expires_at": "2030-01-01"}, E.BAD_RELATION),
        ]
        for spec, code in cases:
            with self.subTest(spec=spec), self.assertRaises(E.AuthzError) as cm:
                B.delete_spec(spec)
            self.assertEqual(cm.exception.code, code)
            self.assertIsInstance(cm.exception, ValueError)   # legacy `except ValueError` guards still catch it

    def test_lock_is_a_unit_and_principals(self):
        self.assertEqual([f'{s["subject"]["type"]}:{s["subject"]["id"]}' for s in B.lock_specs("n1")], ["user:*", "share_link:*"])
        self.assertEqual(B.principal_for("share_link:L1"), {"type": "share_link", "id": "L1"})
        self.assertEqual(B.principal_for("user_x"), {"type": "user", "id": "user_x"})
        self.assertEqual(B.to_engine_relation("tenant_viewer"), "org_viewer")

    def test_config_mirror_and_prefix(self):
        with open(os.path.join(ROOT, "cortex-gateway", "config", "authz_engine.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f), CFG)
        from schema_guard import SHARE_LINK_SUBJECT_PREFIX
        self.assertEqual(CFG["principal_prefixes"]["share_link"], SHARE_LINK_SUBJECT_PREFIX)

    def test_images_copy_the_contract(self):
        for name in ("Dockerfile", "Dockerfile.bento", "Dockerfile.worker"):
            text = open(os.path.join(ROOT, "src", "mcp_server", name), encoding="utf-8").read()
            self.assertRegex(text, r"COPY (\. \.|src/mcp_server/ \./)", name)   # the whole package, incl. authz_engine.json
        self.assertIn("authzed==", open(os.path.join(ROOT, "src", "mcp_server", "requirements-docker.txt"), encoding="utf-8").read())


class ModeTest(unittest.TestCase):
    def test_modes(self):
        self.assertEqual(A.mode({}), "permify")
        self.assertEqual(A.mode({"AUTHZ_ENGINE_MODE": "spicedb"}), "spicedb")
        for bad in ("dual_write", "permfy"):
            with self.subTest(bad=bad), self.assertRaises(E.AuthzError) as cm:
                A.mode({"AUTHZ_ENGINE_MODE": bad})
            self.assertEqual(cm.exception.code, E.BAD_MODE)

    def test_unconfigured_is_a_noop_like_before(self):
        env = {k: v for k, v in os.environ.items() if k not in ("PERMIFY_API_URL", "AUTHZ_ENGINE_URL", "AUTHZ_ENGINE_MODE")}
        old = os.environ.copy()
        os.environ.clear(); os.environ.update(env)
        try:
            self.assertFalse(A.configured())
            self.assertIsNone(run(A.list_viewable_node_ids("user_a")))
            run(A.register_node_owner("n1", "user_o"))
        finally:
            os.environ.clear(); os.environ.update(old)


class IngestionGateTest(unittest.TestCase):
    def test_unconfigured_engine_is_logged_as_an_alert_not_skipped_silently(self):
        import io
        from contextlib import redirect_stdout
        try:
            from ingestion_engine import IngestionEngine
        except Exception as exc:  # pragma: no cover
            self.skipTest(f"ingestion_engine not importable here: {exc}")
        e = IngestionEngine.__new__(IngestionEngine)
        e.owner_id, e.tenant_id, e.visibility = "user_o", "org_x", "private"
        old = {k: os.environ.pop(k, None) for k in ("PERMIFY_API_URL", "AUTHZ_ENGINE_URL", "TEST_TENANT", "AUTHZ_ENGINE_MODE")}
        try:
            buf = io.StringIO()
            with redirect_stdout(buf), self.assertLogs("ingestion_engine", level="ERROR"):
                e._register_with_permify(["a", "b"])
            self.assertIn("[AUTHZ] ALERT", buf.getvalue())
        finally:
            for k, v in old.items():
                if v is not None:
                    os.environ[k] = v


class FakeSpice:
    """In-memory relationship store behind the real typed request/response messages."""

    def __init__(self):
        self.rels, self.calls, self.n, self.fail_read, self.viewable = {}, [], 0, None, []

    @staticmethod
    def key(r):
        return (r.resource.object_type, r.resource.object_id, r.relation, r.subject.object.object_type, r.subject.object.object_id, r.subject.optional_relation)

    async def WriteRelationships(self, req):
        self.calls.append(("write", req))
        for u in req.updates:
            if u.operation == v1.RelationshipUpdate.OPERATION_DELETE:
                self.rels.pop(self.key(u.relationship), None)
            else:
                self.rels[self.key(u.relationship)] = u.relationship
        self.n += 1
        return v1.WriteRelationshipsResponse(written_at=v1.ZedToken(token=f"tok-{self.n}"))

    async def DeleteRelationships(self, req):
        raise AssertionError("the filter API DeleteRelationships must never be called")

    async def ReadRelationships(self, req):
        self.calls.append(("read", req))
        if self.fail_read:
            e, self.fail_read = self.fail_read, None
            raise e
        f = req.relationship_filter
        rows = [r for r in self.rels.values() if r.resource.object_type == f.resource_type
                and (not f.optional_resource_id or r.resource.object_id == f.optional_resource_id)]
        start = int(req.optional_cursor.token) if req.HasField("optional_cursor") else 0
        for i, r in enumerate(rows[start:start + (req.optional_limit or len(rows))]):
            yield v1.ReadRelationshipsResponse(relationship=r, after_result_cursor=v1.Cursor(token=str(start + i + 1)))

    async def CheckPermission(self, req):
        self.calls.append(("check", req))
        return v1.CheckPermissionResponse(permissionship=v1.CheckPermissionResponse.PERMISSIONSHIP_NO_PERMISSION,
                                          checked_at=v1.ZedToken(token="checked-1"))

    async def LookupResources(self, req):
        self.calls.append(("lookup", req))
        start = int(req.optional_cursor.token) if req.HasField("optional_cursor") else 0
        for i, nid in enumerate(self.viewable[start:start + req.optional_limit]):
            yield v1.LookupResourcesResponse(resource_object_id=nid, after_result_cursor=v1.Cursor(token=str(start + i + 1)))


class _Err(Exception):
    def __init__(self, code, msg=""):
        super().__init__(msg or str(code))
        self.code = code
        self.details = msg or str(code)


@unittest.skipUnless(HAVE_AUTHZED, "authzed (authzed-py) is not installed; SpiceDB backend tests skipped (pip install authzed==1.25.0)")
class SpiceBackendTest(unittest.TestCase):
    def setUp(self):
        from authz_engine.spicedb import SpiceDB
        self.fake = FakeSpice()
        self.store = TokenStore(MemoryRedis())
        self.sp = SpiceDB(client=self.fake, token_store=self.store, env={})

    def test_exact_delete_leaves_neighbours(self):
        sp = self.sp
        for n, u in (("n", "user_a"), ("m", "user_a"), ("n", "user_c")):
            run(sp.apply(writes=[sp._spec("node", n, "shared_viewer", {"type": "user", "id": u})]))
        run(sp.apply(deletes=[sp._spec("node", "n", "shared_viewer", {"type": "user", "id": "user_a"})]))
        self.assertEqual(sorted(k[1] + k[4] for k in self.fake.rels), ["muser_a", "nuser_c"])
        with self.assertRaises(E.AuthzError):
            run(sp.apply(deletes=[{"resource": node("n"), "relatoin": "shared_viewer", "subject": {"type": "user", "id": "u"}}]))

    def test_lock_unit_alias_and_hidden_row(self):
        run(self.sp.set_locked("n", True))
        self.assertEqual(len(self.fake.rels), 2)
        self.assertEqual(len([c for c in self.fake.calls if c[0] == "write"]), 1)
        self.assertEqual(run(self.sp.list_node_access("n")), [])
        run(self.sp.set_locked("n", False))
        self.assertEqual(len(self.fake.rels), 0)
        run(self.sp.set_tenant_tier("n", "org_1", True))
        self.assertEqual(next(iter(self.fake.rels.values())).relation, "org_viewer")
        self.assertEqual(run(self.sp.list_node_access("n"))[0]["relation"], "tenant_viewer")

    def test_tokens_and_degraded_mode(self):
        run(self.sp.list_node_access("n"))
        self.assertTrue(self.fake.calls[-1][1].consistency.fully_consistent)
        run(self.sp.write_owner("n", "user_o"))
        self.assertEqual(run(self.store.read()), "tok-1")
        run(self.sp.list_node_access("n"))
        self.assertEqual(self.fake.calls[-1][1].consistency.at_least_as_fresh.token, "tok-1")
        self.fake.fail_read = _Err(3, "invalid revision requested")
        self.assertEqual(len(run(self.sp.list_node_access("n"))), 1)   # answer still returned
        self.assertTrue(run(self.store.is_degraded()))
        run(self.sp.check_permission("n", "user_o"))                    # fully consistent check re-seeds
        self.assertEqual((run(self.store.read()), run(self.store.is_degraded())), ("checked-1", False))

    def test_explicit_header_token_wins(self):
        run(self.sp.list_viewable_node_ids("user_a", token="gateway-token"))
        self.assertEqual(self.fake.calls[-1][1].consistency.at_least_as_fresh.token, "gateway-token")

    def test_pagination_lossless_and_unavailable(self):
        self.fake.viewable = [f"n{i}" for i in range(2500)]
        ids = run(self.sp.list_viewable_node_ids("user_a"))
        self.assertEqual((len(ids), len(set(ids))), (2500, 2500))
        self.fake.fail_read = _Err(14, "down")
        with self.assertRaises(E.AuthzError) as cm:
            run(self.sp.list_node_access("n"))
        self.assertEqual(cm.exception.code, E.UNAVAILABLE)

    def test_batched_ingestion_is_one_call(self):
        A._use_backend(self.sp)
        old = os.environ.get("AUTHZ_ENGINE_MODE")
        os.environ["AUTHZ_ENGINE_MODE"] = "spicedb"
        try:
            run(A.register_nodes("user_o", ["a", "b"], org_wide_ids=["a"], tenant_org_id="org_1", parent_edges=[("a", "b")], locked_ids=["b"]))
        finally:
            A._use_backend(None)
            os.environ.pop("AUTHZ_ENGINE_MODE") if old is None else os.environ.__setitem__("AUTHZ_ENGINE_MODE", old)
        writes = [c for c in self.fake.calls if c[0] == "write"]
        self.assertEqual(len(writes), 1)
        self.assertEqual(len(writes[0][1].updates), 2 + 1 + 1 + 2)   # owners, org tier, parent, lock pair
        self.assertEqual(run(self.store.read()), "tok-1")

    def test_checks_never_seed_unless_degraded_and_never_from_explicit_token(self):
        run(self.sp.check_permission("n", "user_a"))
        self.assertIsNone(run(self.store.read()), "a check with no degradation never seeds")
        run(self.sp.write_owner("n", "user_o"))
        run(self.sp.check_permission("n", "user_a"))
        self.assertEqual(run(self.store.read()), "tok-1", "a check never overwrites the token a write recorded")
        run(self.store.mark_degraded("test"))
        run(self.sp.check_permission("n", "user_a", token="explicit-header-token"))
        self.assertEqual(run(self.store.read()), "tok-1", "an explicit x-authz-token never seeds")
        run(self.sp.check_permission("n", "user_a"))   # degraded + fully consistent: the one allowed seed
        self.assertEqual((run(self.store.read()), run(self.store.is_degraded())), ("checked-1", False))

    def test_lost_lock_records_nothing_and_release_is_atomic(self):
        r = MemoryRedis()
        store = TokenStore(r)
        run(r.set(token_key(), "older"))

        async def go():
            async with store.write_lock() as lock:
                await r.set(CFG["consistency"]["write_lock_key"], "someone-else", px=60000)   # ours expired, another writer took it
                return await lock.record("mine")
        self.assertFalse(run(go()))
        self.assertEqual((run(r.get(token_key())), run(store.is_degraded())), (None, True))
        self.assertEqual(run(r.get(CFG["consistency"]["write_lock_key"])), "someone-else", "release did not delete the successor's lock")

    def test_non_revision_invalid_argument_surfaces_and_ids_are_validated(self):
        run(self.sp.write_owner("n", "user_o"))
        self.fake.fail_read = _Err(3, "object id has bad characters")
        with self.assertRaises(_Err):
            run(self.sp.list_node_access("n"))
        self.assertFalse(run(self.store.is_degraded()), "a bad-id error is not a token problem")
        for bad in ("bad id", "a\n"):
            with self.assertRaises(E.AuthzError) as cm:
                run(self.sp.check_permission(bad, "user_a"))
            self.assertEqual(cm.exception.code, E.BAD_ID)
        with self.assertRaises(E.AuthzError):
            run(self.sp.list_node_access("n n"))

    def test_spicedb_mode_needs_a_shared_store(self):
        old = {k: os.environ.get(k) for k in ("AUTHZ_ENGINE_MODE", "AUTHZ_LOCAL_TOKEN_STORE")}
        os.environ["AUTHZ_ENGINE_MODE"] = "spicedb"
        os.environ.pop("AUTHZ_LOCAL_TOKEN_STORE", None)
        A._spicedb = None
        try:
            with self.assertRaises(E.AuthzError) as cm:
                A._engine()
            self.assertEqual(cm.exception.code, E.NOT_CONFIGURED)
            A.init(MemoryRedis())
            self.assertIsNotNone(A._engine())
        finally:
            A._spicedb, A._shared_store = None, False
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)

    def test_no_credential_default(self):
        from authz_engine.spicedb import connection_from_env
        with self.assertRaises(E.AuthzError):
            connection_from_env({})
        with self.assertRaises(E.AuthzError):
            connection_from_env({"AUTHZ_ENGINE_URL": "h:443"})


class WrapRedisTest(unittest.TestCase):
    def test_async_client_is_used_as_is_and_sync_client_is_wrapped(self):
        from authz_engine.token_store import AsyncFromSync, PerLoopRedis, wrap_redis
        try:
            import fakeredis
            import fakeredis.aioredis
        except ImportError:
            self.skipTest("fakeredis not installed (dev dependency of this test only)")
        aclient = fakeredis.aioredis.FakeRedis()
        self.assertIsInstance(wrap_redis(aclient), PerLoopRedis, "a real redis.asyncio client must not be wrapped (its commands return awaitables, not coroutines)")
        sclient = fakeredis.FakeRedis()
        self.assertIsInstance(wrap_redis(sclient), AsyncFromSync)

    def test_token_store_works_on_a_real_asyncio_client_and_a_sync_one(self):
        from authz_engine.token_store import wrap_redis
        try:
            import fakeredis
            import fakeredis.aioredis
            import lupa  # noqa: F401  fakeredis needs it to run Lua
        except ImportError:
            self.skipTest("fakeredis[lua] not installed")

        async def scenario(raw):
            store = TokenStore(wrap_redis(raw))
            async with store.write_lock() as lock:
                await lock.renew()
                self.assertTrue(await lock.record("tok-A"))
            self.assertEqual(await store.read(), "tok-A")
            await store.mark_degraded("t")
            self.assertTrue(await store.seed_while_degraded("tok-B"))   # the Lua scripts run on the real client
            self.assertEqual((await store.read(), await store.is_degraded()), ("tok-B", False))
            self.assertFalse(await store.seed_while_degraded("tok-C"), "not degraded any more: no seed")
            self.assertEqual(await store.read(), "tok-B")
        for raw in (fakeredis.aioredis.FakeRedis(decode_responses=True), fakeredis.FakeRedis(decode_responses=True)):
            run(scenario(raw))

    def test_seed_is_best_effort_and_decided_by_the_shared_key_only(self):
        class Boom(MemoryRedis):
            async def set(self, *a, **k):
                raise RuntimeError("redis down")
        self.assertFalse(run(TokenStore(Boom()).seed_while_degraded("t")), "a Redis error never propagates")
        r = MemoryRedis()
        st = TokenStore(r)
        run(st.mark_degraded("x"))
        run(r.delete(CFG["consistency"]["degraded_key"]))   # another instance cleared it
        self.assertFalse(run(st.seed_while_degraded("regress")), "the stale local flag alone cannot authorise a seed")
        run(r.set(CFG["consistency"]["write_lock_key"], "writer", nx=True, px=60000))
        run(r.set(CFG["consistency"]["degraded_key"], "1"))
        self.assertFalse(run(st.seed_while_degraded("t")), "a busy lock is skipped without waiting")


class DegradedRecoveryTest(unittest.TestCase):
    def test_absent_shared_key_clears_the_local_flag_and_skips_the_lock(self):
        r = MemoryRedis()
        st = TokenStore(r)
        run(st.mark_degraded("x"))
        run(r.delete(CFG["consistency"]["degraded_key"]))   # TTL expired / another instance recovered
        self.assertFalse(run(st.is_degraded()), "Redis answered: absent key means recovered, the stale local flag is not trusted")
        self.assertFalse(st.has_owed_stale_delete())
        run(st.mark_degraded("y"))
        run(r.delete(CFG["consistency"]["degraded_key"]))
        calls = []
        orig = r.set

        async def spy(k, *a, **kw):
            calls.append(k)
            return await orig(k, *a, **kw)
        r.set = spy
        self.assertFalse(run(st.seed_while_degraded("t")))
        self.assertEqual(calls, [], "no degraded key: the lock is never taken")

    @staticmethod
    def _flaky():
        class Flaky(MemoryRedis):
            down = False

            async def get(self, k):
                if self.down:
                    raise RuntimeError("down")
                return await super().get(k)

            async def set(self, *a, **kw):
                if self.down:
                    raise RuntimeError("down")
                return await super().set(*a, **kw)

            async def delete(self, k):
                if self.down:
                    raise RuntimeError("down")
                return await super().delete(k)

            async def eval(self, *a):
                if self.down:
                    raise RuntimeError("down")
                return await super().eval(*a)
        return Flaky()

    @staticmethod
    async def _fail_record(st, r):
        async with st.write_lock() as lock:
            r.down = True
            await lock.record("tok-new")

    def test_stale_token_duty_is_pushed_by_a_timer_without_any_read(self):
        """AP-31: a write that succeeded while Redis was down leaves the OLD token; the delete is retried with backoff (config), not lazily."""
        r = self._flaky()
        st = TokenStore(r)
        run(r.set(token_key(), "OLD"))

        async def go():
            await self._fail_record(st, r)
            self.assertTrue(st.has_owed_stale_delete())
            self.assertIsNone(await st.read(), "while owed and unreachable, no token is served")
            r.down = False
            await asyncio.sleep(CFG["consistency"]["degraded_push"]["initial_ms"] * 4 / 1000.0 + 0.1)
            self.assertFalse(st.has_owed_stale_delete())
            self.assertIsNone(await r.get(token_key()))
            self.assertEqual(await r.get(CFG["consistency"]["degraded_key"]), "1")
        run(go())

    def test_a_later_plain_mark_does_not_discharge_the_duty_without_deleting(self):
        r = self._flaky()
        st = TokenStore(r)
        run(r.set(token_key(), "OLD"))

        async def go():
            await self._fail_record(st, r)
            await st.mark_degraded("engine refused the recorded token")   # still down
            self.assertTrue(st.has_owed_stale_delete())
            r.down = False
            await st.mark_degraded("plain mark after recovery")
            self.assertFalse(st.has_owed_stale_delete())
            self.assertIsNone(await r.get(token_key()), "the stale token is deleted before the duty is cleared")
        run(go())

    def test_a_failed_read_is_transient_and_never_deletes_the_valid_token(self):
        r = self._flaky()
        st = TokenStore(r)
        run(r.set(token_key(), "VALID"))
        r.down = True
        self.assertIsNone(run(st.read()))
        r.down = False
        self.assertFalse(st.has_owed_stale_delete())
        self.assertEqual(run(r.get(token_key())), "VALID")
        self.assertIsNone(run(r.get(CFG["consistency"]["degraded_key"])))
        self.assertEqual((run(st.is_degraded()), run(st.read())), (False, "VALID"))

    @unittest.skipUnless(HAVE_AUTHZED, "authzed not installed")
    def test_applied_write_with_unremovable_stale_token_is_reported(self):
        from authz_engine.spicedb import SpiceDB
        r = self._flaky()
        fake = FakeSpice()
        orig = fake.WriteRelationships

        async def write_then_redis_dies(req):
            resp = await orig(req)
            r.down = True
            return resp
        fake.WriteRelationships = write_then_redis_dies
        sp = SpiceDB(client=fake, token_store=TokenStore(r), env={})
        with self.assertRaises(E.AuthzError) as cm:
            run(sp.write_owner("n", "user_o"))
        self.assertEqual(cm.exception.code, E.TOKEN_UNSYNCED)
        self.assertEqual(len(fake.rels), 1, "the write itself was applied")

    def test_unreachable_redis_is_degraded(self):
        class Down(MemoryRedis):
            async def get(self, k):
                raise RuntimeError("down")
        self.assertTrue(run(TokenStore(Down()).is_degraded()))


class CrossLoopTest(unittest.TestCase):
    """Ingestion calls the adapter from asyncio.run inside a worker thread; a loop-bound asyncio client must not be shared with it."""

    def test_other_thread_loop_uses_a_loop_free_client(self):
        try:
            import fakeredis
            import fakeredis.aioredis
            import lupa  # noqa: F401
        except ImportError:
            self.skipTest("fakeredis[lua] not installed")
        import threading
        from authz_engine.token_store import PerLoopRedis, wrap_redis
        server = fakeredis.FakeServer()
        aclient = fakeredis.aioredis.FakeRedis(server=server, decode_responses=True)
        wrapped = wrap_redis(aclient, sync_factory=lambda: fakeredis.FakeRedis(server=server, decode_responses=True))
        self.assertIsInstance(wrapped, PerLoopRedis)
        store = TokenStore(wrapped)
        results = {}

        async def on_main():
            async with store.write_lock() as lock:
                results["main"] = await lock.record("tok-main")

        def in_thread():
            async def go():
                results["thread_read"] = await store.read()   # another loop: must not touch the main loop's client
                async with store.write_lock() as lock:
                    results["thread"] = await lock.record("tok-thread")
            asyncio.run(go())
        run(on_main())
        t = threading.Thread(target=in_thread)
        t.start(); t.join()
        self.assertEqual(results, {"main": True, "thread_read": "tok-main", "thread": True})
        self.assertEqual(run(store.read()), "tok-thread")


class ConfiguredTest(unittest.TestCase):
    def test_configured_reads_env_and_never_builds_the_engine(self):
        old = {k: os.environ.pop(k, None) for k in ("AUTHZ_ENGINE_MODE", "PERMIFY_API_URL", "AUTHZ_ENGINE_URL", "AUTHZ_LOCAL_TOKEN_STORE")}
        saved = (A._spicedb, A._shared_store, A._override)
        A._spicedb, A._shared_store, A._override = None, False, None
        try:
            os.environ["AUTHZ_ENGINE_MODE"] = "spicedb"
            self.assertFalse(A.configured())   # spicedb mode without init(): must not raise
            os.environ["AUTHZ_ENGINE_URL"] = "h:443"
            self.assertTrue(A.configured())
            self.assertIsNone(A._spicedb, "configured() built nothing")
            os.environ["AUTHZ_ENGINE_MODE"] = "permify"
            self.assertFalse(A.configured())
            os.environ["PERMIFY_API_URL"] = "http://x"
            self.assertTrue(A.configured())
        finally:
            A._spicedb, A._shared_store, A._override = saved
            for k in ("AUTHZ_ENGINE_MODE", "PERMIFY_API_URL", "AUTHZ_ENGINE_URL"):
                os.environ.pop(k, None)
            for k, v in old.items():
                if v is not None:
                    os.environ[k] = v

    def test_init_from_env_defers_a_missing_redis_url_to_first_use(self):
        old = {k: os.environ.pop(k, None) for k in ("AUTHZ_ENGINE_MODE", "REDIS_URL", "AUTHZ_LOCAL_TOKEN_STORE")}
        saved = (A._spicedb, A._shared_store, A._init_error, A._override)
        A._spicedb, A._shared_store, A._init_error, A._override = None, False, None, None
        os.environ["AUTHZ_ENGINE_MODE"] = "spicedb"
        try:
            A.init_from_env()   # does not raise (same as the JS port): the error is deferred
            with self.assertRaises(E.AuthzError) as cm:
                A._engine()
            self.assertEqual(cm.exception.code, E.NOT_CONFIGURED)
            self.assertIn("REDIS_URL", str(cm.exception))
            os.environ["AUTHZ_ENGINE_MODE"] = "permify"
            A.init_from_env()   # no-op in permify mode, no REDIS_URL needed
        finally:
            A._spicedb, A._shared_store, A._init_error, A._override = saved
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)

    def test_sync_fallback_is_built_from_the_clients_own_settings(self):
        from authz_engine.token_store import _sync_from_async
        try:
            import redis.asyncio as ar
        except ImportError:
            self.skipTest("redis not installed")
        old = os.environ.pop("REDIS_URL", None)
        os.environ["REDIS_URL"] = "redis://some-other-host:1/9"   # must be ignored: the passed client decides
        try:
            for url, host, port, db, ssl in (("redis://:pw@h1:6380/2", "h1", 6380, 2, False), ("rediss://h2:6381/0", "h2", 6381, 0, True)):
                kw = _sync_from_async(ar.Redis.from_url(url)).connection_pool.connection_kwargs
                self.assertEqual((kw["host"], kw["port"], kw["db"]), (host, port, db))
                self.assertEqual(kw.get("password"), "pw" if "pw@" in url else None)
                self.assertEqual("SSL" in _sync_from_async(ar.Redis.from_url(url)).connection_pool.connection_class.__name__, ssl)
            u = _sync_from_async(ar.Redis.from_url("unix:///tmp/r.sock?db=3")).connection_pool
            self.assertEqual((u.connection_kwargs["path"], u.connection_kwargs["db"]), ("/tmp/r.sock", 3))
        finally:
            os.environ.pop("REDIS_URL", None)
            if old is not None:
                os.environ["REDIS_URL"] = old

    def test_legacy_relations_merge_per_type_and_stream_deadlines_come_from_config(self):
        # legacy merge keeps the shared relations of a type that ALSO has legacy ones (never replaces the whole type)
        merged = B.relations_of("node", legacy=True)
        self.assertIn("shared_viewer", merged)
        self.assertEqual(B.relations_of("agent", legacy=True), {"delegated_by": ["user"]})
        self.assertIsNone(B.relations_of("agent", legacy=False))
        self.assertGreater(CFG["stream_timeout_ms"], CFG["timeout_ms"])
        self.assertLess(CFG["timeout_ms"], CFG["consistency"]["write_lock_ttl_ms"])
        self.assertEqual(set(CFG["stream_methods"]), {"ReadRelationships", "LookupResources", "LookupSubjects"})

    def test_legacy_permify_agent_stays_deletable_until_p8(self):
        spec = {"resource": {"type": "agent", "id": "a1"}, "relation": "delegated_by", "subject": {"type": "user", "id": "u1"}}
        B.delete_spec(spec, check_ids=False, legacy=True)
        with self.assertRaises(E.AuthzError):
            B.delete_spec(spec)   # SpiceDB path: the agent subject is gone (D-76)

    def test_legacy_permify_node_shared_viewer_agent_is_deletable(self):
        spec = {"resource": {"type": "node", "id": "n1"}, "relation": "shared_viewer", "subject": {"type": "agent", "id": "a1"}}
        B.delete_spec(spec, check_ids=False, legacy=True)
        with self.assertRaises(E.AuthzError):
            B.delete_spec(spec)   # SpiceDB path never accepts an agent subject
        self.assertEqual(set(B.relations_of("node", legacy=True)["shared_viewer"]), {"user", "group#member", "share_link", "agent"})
        from authz_engine import permify as P
        P._exact_tuple_filter({"entity": {"type": "node", "id": "n1"}, "relation": "shared_viewer", "subject": {"type": "agent", "id": "a1"}})


class WriteLockTest(unittest.TestCase):
    def test_held_lock_times_out_loudly(self):
        r = MemoryRedis()
        run(r.set(CFG["consistency"]["write_lock_key"], "other", nx=True, px=60000))
        store = TokenStore(r)

        async def go():
            async with store.write_lock():
                pass
        with self.assertRaises(E.AuthzError) as cm:
            run(go())
        self.assertEqual(cm.exception.code, E.WRITE_LOCK_TIMEOUT)


class GuardTest(unittest.TestCase):
    """No direct Permify/SpiceDB access outside the adapter (design section 5). Rules: cortex-gateway/config/authz_guard.json."""

    def test_no_direct_engine_access_outside_adapter(self):
        with open(os.path.join(ROOT, "cortex-gateway", "config", "authz_guard.json"), encoding="utf-8") as f:
            g = json.load(f)
        banned = [re.compile(p) for p in g["banned"]]
        offenders, seen = [], set()
        for top in g["roots"]:
            for dp, dns, fns in os.walk(os.path.join(ROOT, top)):
                dns[:] = [d for d in dns if d not in g["skip_dirs"]]
                rel_dir = os.path.relpath(dp, ROOT)
                if rel_dir in g["adapter_dirs"]:
                    continue
                for fn in fns:
                    if not fn.endswith(tuple(g["extensions"])):
                        continue
                    rel = os.path.join(rel_dir, fn)
                    try:
                        with open(os.path.join(dp, fn), encoding="utf-8") as fh:
                            text = fh.read()
                    except UnicodeDecodeError:
                        continue
                    if rel in g["allow"]:
                        seen.add(rel)
                        continue
                    offenders += [(rel, p.pattern) for p in banned if p.search(text)]
        self.assertEqual(offenders, [], "direct engine access outside authz_engine: use the adapter")
        self.assertEqual(sorted(set(g["allow"]) - seen), [], "stale allow-list entry: remove it")

    def test_every_script_that_touches_the_adapter_inits_the_shared_store(self):
        with open(os.path.join(ROOT, "cortex-gateway", "config", "authz_guard.json"), encoding="utf-8") as f:
            si = json.load(f)["script_init"]
        missing, listed = [], []
        for d in si["py_dirs"]:
            for dp, dns, fns in os.walk(os.path.join(ROOT, d)):
                dns[:] = [x for x in dns if x not in ("archive", "__pycache__", "node_modules")]
                for fn in fns:
                    if not fn.endswith(".py"):
                        continue
                    with open(os.path.join(dp, fn), encoding="utf-8") as fh:
                        text = fh.read()
                    if not re.search(r"^\s*(from|import) authz_engine\b", text, re.M):
                        continue
                    rel = os.path.relpath(os.path.join(dp, fn), ROOT)
                    listed.append(rel)
                    code = re.sub(r"(?m)#.*$", "", re.sub(r'(?s)(\'\'\'|""").*?\1', "", text))   # a real call, not a comment or docstring
                    call = re.search(r"\b" + re.escape(si["py_call"]), code)
                    first_use = re.search(r"\b(_configured|configured|write_parent_tuple|write_privacy_attribute|register_node_owner|make_tenant_wide|list_node_access|list_viewable_node_ids)\(", code)
                    if rel in si["exempt"]:
                        continue
                    if not call or (first_use and call.start() > first_use.start()):
                        missing.append(rel)
        self.assertEqual(missing, [], f"scripts using the adapter must call {si['py_call']} before first use")
        self.assertGreaterEqual(len(listed), si["min_py_scripts"], "the scan found the known scripts")


if __name__ == "__main__":
    unittest.main()
