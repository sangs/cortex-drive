"""ZedToken store (design section 6): opaque tokens, never compared. Monotonicity by a Redis mutex held across
"engine write + record token". A failed record never fails a write that already succeeded: the key is deleted, degraded
mode is set, reads use fully_consistent until a fully consistent check re-seeds. Same keys and rules as token_store.js.
With no Redis client an in-process store is used (scripts, tests)."""
import asyncio
import logging
import secrets
import time
from contextlib import asynccontextmanager

from . import errors as E
from .config import CFG

_C = CFG["consistency"]
_log = logging.getLogger(__name__)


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

    async def record(self, token) -> bool:
        """Never raises: the engine write already happened."""
        if not token:
            await self.mark_degraded("engine returned no token")
            return False
        try:
            await self.r.set(token_key(), token)
            return True
        except Exception as exc:
            _log.error("[AUTHZ-TOKEN] lost: could not record token: %s", exc)
            try:
                await self.r.delete(token_key())
            except Exception:
                pass
            await self.mark_degraded("record failed")
            return False

    async def seed(self, token) -> bool:
        ok = await self.record(token) if token else False
        if ok:
            await self.clear_degraded()
        return ok

    @asynccontextmanager
    async def write_lock(self):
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
        try:
            yield
        finally:
            try:
                cur = await self.r.get(_C["write_lock_key"])
                cur = cur.decode() if isinstance(cur, bytes) else cur
                if cur == owner:
                    await self.r.delete(_C["write_lock_key"])
            except Exception:
                pass  # the TTL frees it
