"""ZedToken store (design section 6): opaque tokens, never compared. Same rules as token_store.js, so a token can never regress:
only engine writes record a token and only while holding the write mutex (atomic Lua: ownership check + set); a check never seeds,
except one fully_consistent read made while degraded, under the mutex and only if still degraded; the mutex TTL exceeds the per-call
gRPC deadline, is renewed per batch and released by an atomic compare-and-delete. A failed record never fails a write that succeeded:
degraded mode makes reads fully_consistent. With no Redis client an in-process store is used only when explicitly allowed."""
import asyncio
import inspect
import logging
import os
import secrets
import threading
import time
from contextlib import asynccontextmanager

from . import errors as E
from .config import CFG

_C = CFG["consistency"]
_log = logging.getLogger(__name__)

LUA_RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"
LUA_RENEW = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end"
# Seed: owner of the lock AND the shared degraded key still present, then set the token and clear degraded, all in one script.
LUA_SEED = ("if redis.call('get', KEYS[1]) == ARGV[1] and redis.call('exists', KEYS[2]) == 1 then "
            "redis.call('set', KEYS[3], ARGV[2]) redis.call('del', KEYS[2]) return 1 else return 0 end")
LUA_RECORD = "if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('set', KEYS[2], ARGV[2]) return 1 else return 0 end"


def token_key() -> str:
    return _C["token_key"].replace("{authz_tenant}", CFG["authz_tenant"])


class MemoryRedis:
    """The async subset of redis.asyncio used below."""

    def __init__(self):
        self._d: dict = {}

    def _live(self, k):
        e = self._d.get(k)
        if e and e[1] and e[1] < time.time():
            self._d.pop(k, None)
            return None
        return e

    async def get(self, k):
        e = self._live(k)
        return e[0] if e else None

    async def set(self, k, v, nx=False, px=None, ex=None):
        if nx and self._live(k):
            return None
        ttl = (px / 1000.0) if px else (ex if ex else 0)
        self._d[k] = (str(v), time.time() + ttl if ttl else 0)
        return True

    async def delete(self, k):
        return 1 if self._d.pop(k, None) else 0

    async def eval(self, script, _n, *a):
        if script == LUA_RELEASE:
            return await self.delete(a[0]) if await self.get(a[0]) == a[1] else 0
        if script == LUA_RENEW:
            e = self._live(a[0])
            if e and e[0] == a[1]:
                self._d[a[0]] = (e[0], time.time() + int(a[2]) / 1000.0)
                return 1
            return 0
        if script == LUA_RECORD:
            if await self.get(a[0]) == a[2]:
                await self.set(a[1], a[3])
                return 1
            return 0
        if script == LUA_SEED:
            if await self.get(a[0]) == a[3] and await self.get(a[1]) is not None:
                await self.set(a[2], a[4])
                await self.delete(a[1])
                return 1
            return 0
        raise RuntimeError("MemoryRedis: unknown script")


class TokenStore:
    def __init__(self, redis=None):
        self.r = redis or MemoryRedis()
        # True only while Redis could NOT be told we are degraded (it was unreachable). Redis is the truth otherwise; the flag exists because
        # a write that succeeded while Redis was down leaves the OLD token in Redis, and a recovered Redis with no degraded key would serve it.
        self._unpropagated = False

    async def mark_degraded(self, reason: str) -> None:
        _log.error("[AUTHZ-TOKEN] degraded: %s", reason)
        try:
            await self.r.set(_C["degraded_key"], "1", ex=_C["degraded_ttl_s"])
            self._unpropagated = False
        except Exception:
            self._unpropagated = True

    async def is_degraded(self) -> bool:
        """Redis is the truth when it answers (key present = degraded). Unreachable = degraded. A degraded mark Redis never received is pushed
        on recovery together with removal of the possibly stale token, and this read stays degraded (fully_consistent)."""
        try:
            v = await self.r.get(_C["degraded_key"])
        except Exception:
            return True
        if v:
            return True
        if self._unpropagated:
            try:
                await self.r.delete(token_key())
                await self.r.set(_C["degraded_key"], "1", ex=_C["degraded_ttl_s"])
                self._unpropagated = False
            except Exception:
                pass  # still unreachable
            return True
        return False

    async def clear_degraded(self) -> None:
        self._unpropagated = False
        try:
            await self.r.delete(_C["degraded_key"])
        except Exception:
            pass

    async def read(self):
        try:
            v = await self.r.get(token_key())
            return v.decode() if isinstance(v, bytes) else (v or None)
        except Exception as exc:
            await self.mark_degraded(f"read failed: {exc}")
            return None

    @staticmethod
    def _txt(v):
        return v.decode() if isinstance(v, bytes) else v

    @asynccontextmanager
    async def write_lock(self):
        """Yields a Lock handle: `await lock.renew()` before each batch, `await lock.record(token)` after each write."""
        owner = secrets.token_hex(8)
        deadline = time.time() + _C["write_lock_wait_ms"] / 1000.0
        while True:
            try:
                got = await self.r.set(_C["write_lock_key"], owner, nx=True, px=_C["write_lock_ttl_ms"])
            except Exception as exc:
                raise E.AuthzError(E.UNAVAILABLE, f"write lock store unavailable: {exc}") from exc
            if got:
                break
            if time.time() >= deadline:
                raise E.AuthzError(E.WRITE_LOCK_TIMEOUT, f'no write lock within {_C["write_lock_wait_ms"]} ms')
            await asyncio.sleep(_C["write_lock_poll_ms"] / 1000.0)
        store = self

        class Lock:
            async def renew(self):
                try:
                    ok = await store.r.eval(LUA_RENEW, 1, _C["write_lock_key"], owner, str(_C["write_lock_ttl_ms"]))
                except Exception as exc:
                    raise E.AuthzError(E.UNAVAILABLE, f"lock renew failed: {exc}") from exc
                if not ok:
                    raise E.AuthzError(E.WRITE_LOCK_TIMEOUT, "the write lock was lost before the next batch")

            async def record(self, token) -> bool:
                """Never raises: the write already happened. A lost lock or Redis error degrades instead."""
                if not token:
                    await store.mark_degraded("engine returned no token")
                    return False
                try:
                    if await store.r.eval(LUA_RECORD, 2, _C["write_lock_key"], token_key(), owner, token):
                        await store.clear_degraded()
                        return True
                    _log.error("[AUTHZ-TOKEN] lost: write lock no longer owned; token not recorded")
                except Exception as exc:
                    _log.error("[AUTHZ-TOKEN] lost: could not record token: %s", exc)
                try:
                    await store.r.delete(token_key())   # a stale older token must not outlive a lost record
                except Exception:
                    pass
                await store.mark_degraded("record failed")
                return False

        try:
            yield Lock()
        finally:
            try:
                await self.r.eval(LUA_RELEASE, 1, _C["write_lock_key"], owner)
            except Exception:
                pass  # the TTL frees it

    async def seed_while_degraded(self, token) -> bool:
        """Best-effort seed from the checked_at of a FULLY CONSISTENT read made while degraded. One attempt at the lock (single SET NX,
        never waits: a busy lock means a write is about to record a newer token), then ONE script decides "still degraded" from the
        shared Redis degraded key and sets the token. No process-local flag is consulted. Every error is logged and swallowed: the check
        SpiceDB already answered must never fail because of Redis."""
        if not token:
            return False
        owner = secrets.token_hex(8)
        try:
            if not await self.r.get(_C["degraded_key"]):   # recovered already: no lock, no write
                return False
            if not await self.r.set(_C["write_lock_key"], owner, nx=True, px=_C["write_lock_ttl_ms"]):
                return False
            try:
                done = await self.r.eval(LUA_SEED, 3, _C["write_lock_key"], _C["degraded_key"], token_key(), owner, token)
                if done:
                    self._unpropagated = False
                return bool(done)
            finally:
                try:
                    await self.r.eval(LUA_RELEASE, 1, _C["write_lock_key"], owner)
                except Exception:
                    pass  # the TTL frees it
        except Exception as exc:
            _log.error("[AUTHZ-TOKEN] seed skipped: %s", exc)
            return False


class AsyncFromSync:
    """Async facade over a SYNC redis client (Bento and the worker use redis.Redis, and Bento calls the adapter through a fresh
    event loop per call, where a loop-bound asyncio client would break). The calls are single small commands."""

    def __init__(self, client):
        self._c = client

    async def get(self, k):
        return self._c.get(k)

    async def set(self, k, v, nx=False, px=None, ex=None):
        return self._c.set(k, v, nx=nx, px=px, ex=ex)

    async def delete(self, k):
        return self._c.delete(k)

    async def eval(self, script, n, *a):
        return self._c.eval(script, n, *a)


class PerLoopRedis:
    """An asyncio Redis client is bound to the event loop it was first used on. Callers on another loop or thread (ingestion runs
    asyncio.run inside asyncio.to_thread; Bento builds a loop per call) must not share it. This facade uses the async client only on the
    HOME loop (the first loop that runs in the main thread, where the server's loop lives) and a thread-safe sync client (no loop
    affinity, no cleanup) everywhere else."""

    def __init__(self, async_client, sync_factory):
        self._async = async_client
        self._sync_factory = sync_factory
        self._sync = None
        self._home = None
        self._guard = threading.Lock()

    def _target(self):
        loop = asyncio.get_running_loop()
        with self._guard:
            if self._home is None and threading.current_thread() is threading.main_thread():
                self._home = loop
            if loop is self._home:
                return self._async
            if self._sync is None:
                self._sync = AsyncFromSync(self._sync_factory())
            return self._sync

    async def get(self, k):
        return await self._target().get(k)

    async def set(self, k, v, nx=False, px=None, ex=None):
        return await self._target().set(k, v, nx=nx, px=px, ex=ex)

    async def delete(self, k):
        return await self._target().delete(k)

    async def eval(self, script, n, *a):
        return await self._target().eval(script, n, *a)


def _sync_from_async(client):
    """The sync fallback for off-loop callers. Built from REDIS_URL when set (the same source the async client came from in every
    deployment); introspecting the async pool is the last resort (it can carry asyncio-only options and drops unix-socket paths)."""
    import redis
    url = os.environ.get(CFG["redis_client"]["url_env"])
    if url:
        return redis.Redis.from_url(url, **_redis_options())
    pool = client.connection_pool
    accepted = set(inspect.signature(redis.Redis.__init__).parameters)   # the asyncio pool carries asyncio-only keys (parser, registry...)
    kwargs = {k: v for k, v in pool.connection_kwargs.items() if k in accepted and k not in ("socket_timeout", "socket_connect_timeout")}
    if "SSL" in getattr(pool.connection_class, "__name__", ""):
        kwargs["ssl"] = True
    return redis.Redis(**kwargs, **_redis_options())


def _redis_options() -> dict:
    rc = CFG["redis_client"]
    return {"socket_connect_timeout": rc["connect_timeout_ms"] / 1000.0, "socket_timeout": rc["command_timeout_ms"] / 1000.0}


def wrap_redis(client, sync_factory=None):
    """A redis.asyncio client becomes a PerLoopRedis (safe across loops and threads); a sync client goes through AsyncFromSync. Detected by
    type: the asyncio client's commands are plain functions returning awaitables, so inspect.iscoroutinefunction would misclassify it."""
    try:
        from redis.asyncio import Redis as _AsyncRedis
        if isinstance(client, _AsyncRedis):
            return PerLoopRedis(client, sync_factory or (lambda: _sync_from_async(client)))
    except ImportError:  # pragma: no cover
        pass
    if isinstance(client, (MemoryRedis, AsyncFromSync, PerLoopRedis)):
        return client
    if inspect.iscoroutinefunction(getattr(client, "get", None)):   # a hand-written async fake
        return client
    return AsyncFromSync(client)
