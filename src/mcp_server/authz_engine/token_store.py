"""ZedToken store (design section 6): opaque tokens, never compared. Same rules as token_store.js, so a token can never regress:
only engine writes record a token and only while holding the write mutex (atomic Lua: ownership check + set); a check never seeds,
except one fully_consistent read made while degraded, under the mutex and only if still degraded; the mutex TTL exceeds the per-call
gRPC deadline, is renewed per batch and released by an atomic compare-and-delete. A failed record never fails a write that succeeded:
degraded mode makes reads fully_consistent. With no Redis client an in-process store is used only when explicitly allowed."""
import asyncio
import inspect
import logging
import secrets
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
        self._degraded_local = False

    async def mark_degraded(self, reason: str) -> None:
        self._degraded_local = True
        _log.error("[AUTHZ-TOKEN] degraded: %s", reason)
        try:
            await self.r.set(_C["degraded_key"], "1", ex=_C["degraded_ttl_s"])
        except Exception:  # Redis down: the local flag holds
            pass

    async def is_degraded(self) -> bool:
        try:
            if await self.r.get(_C["degraded_key"]):
                return True
        except Exception:
            return True
        return self._degraded_local

    async def clear_degraded(self) -> None:
        self._degraded_local = False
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
            if not await self.r.set(_C["write_lock_key"], owner, nx=True, px=_C["write_lock_ttl_ms"]):
                return False
            try:
                done = await self.r.eval(LUA_SEED, 3, _C["write_lock_key"], _C["degraded_key"], token_key(), owner, token)
                if done:
                    self._degraded_local = False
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


def wrap_redis(client):
    """A redis.asyncio client as is; any other (sync) client through AsyncFromSync. Detected by type: the asyncio client's commands are
    plain functions returning awaitables, so inspect.iscoroutinefunction would misclassify it."""
    try:
        from redis.asyncio import Redis as _AsyncRedis
        if isinstance(client, _AsyncRedis):
            return client
    except ImportError:  # pragma: no cover
        pass
    if isinstance(client, (MemoryRedis, AsyncFromSync)):
        return client
    probe = getattr(client, "get", None)
    if inspect.iscoroutinefunction(probe):   # a hand-written async fake
        return client
    return AsyncFromSync(client)
