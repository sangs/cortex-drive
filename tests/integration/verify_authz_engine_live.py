"""Live test of the Python adapter against a real SpiceDB (local, throwaway; see scripts/spicedb/run_local_live_tests.sh).
Skips with a message when AUTHZ_ENGINE_URL / SPICEDB_PRESHARED_KEY are unset or authzed is not installed.
Covers: ingestion batch is one call, owner/parent/tier/lock writes, token-pinned read, lookup, node access rows."""
import asyncio
import os
import secrets
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

if not (os.environ.get("AUTHZ_ENGINE_URL") and os.environ.get("SPICEDB_PRESHARED_KEY")):
    print("SKIP verify_authz_engine_live.py: AUTHZ_ENGINE_URL / SPICEDB_PRESHARED_KEY not set")
    sys.exit(0)
try:
    import authzed  # noqa: F401
except ImportError:
    print("SKIP verify_authz_engine_live.py: authzed is not installed (pip install authzed==1.25.0)")
    sys.exit(0)

os.environ["AUTHZ_ENGINE_MODE"] = "spicedb"
import authz_engine as A  # noqa: E402

if os.environ.get("AUTHZ_LIVE_REDIS_URL"):   # a REAL asyncio Redis: Lua scripts, wrap_redis type detection
    import redis.asyncio as aioredis
    A.init(aioredis.Redis.from_url(os.environ["AUTHZ_LIVE_REDIS_URL"], decode_responses=True))

run = secrets.token_hex(3)
i = lambda s: f"{s}_{run}"  # noqa: E731


async def main():
    owner, alice, org = i("user_owner"), i("user_alice"), i("org")
    root, sec, blk = i("root"), i("sec"), i("blk")
    await A.register_nodes(owner, [root, sec, blk], org_wide_ids=[root], tenant_org_id=org,
                           parent_edges=[(root, sec), (sec, blk)], locked_ids=[blk])
    assert await A.check_permission(blk, owner), "owner sees a locked part"
    assert not await A.check_permission(blk, alice), "stranger cannot"
    ids = await A.list_viewable_node_ids(owner)
    assert {root, sec, blk} <= set(ids), ids
    rows = await A.list_node_access(root)
    assert {(t["relation"], t["subject"]["type"]) for t in rows} == {("owner", "user"), ("tenant_viewer", "org")}, rows
    from authz_engine.spicedb import SpiceDB
    sp = A._engine()
    assert isinstance(sp, SpiceDB)
    tok = await sp.store.read()
    assert tok, "ingestion batch recorded a ZedToken"
    assert await sp.list_viewable_node_ids(owner, token=tok), "explicit token read works"
    # ingestion pattern: asyncio.run on a worker thread must not touch the main loop's asyncio Redis client
    assert await asyncio.to_thread(lambda: asyncio.run(A.check_permission(blk, owner))), "cross-loop check on the real Redis"
    await asyncio.to_thread(lambda: asyncio.run(A.register_nodes(owner, [i("late")])))
    assert await sp.store.read(), "a write from another loop recorded its token"
    await sp.set_locked(blk, False)
    print("verify_authz_engine_live.py: ok")

asyncio.run(main())
