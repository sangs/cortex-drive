"""
Guest link-read budget (guest-grouped design §38.1, D-109).

A guest link read must answer inside LINK_READ_BUDGET_S, or say why not. The budget is cooperative: every blocking call
is also capped on its own (link-read driver acquire / connect / retry caps, `neo4j.Query(timeout=remaining)`, Permify
under `asyncio.wait_for`), and this object is the one clock they share.

Answers: pause detected inside the budget (driver "routing information", tool_errors.is_graph_outage) = 503
`graph_unavailable`; budget spent with no such error = 504 `link_read_timeout` (Bento did not confirm a pause).
"""
import random
import time
from typing import Callable, Optional

from neo4j import Query
from neo4j.exceptions import ClientError, ConnectionAcquisitionTimeoutError

from domain_registry import (LINK_READ_BUDGET_S, LINK_READ_ACQUIRE_TIMEOUT_S, LINK_READ_MAX_RETRY_TIME_S,
                             LINK_READ_RETRY_DELAY_S, LINK_READ_RETRY_JITTER, LINK_READ_TIMEOUT_CODE, LINK_READ_TIMEOUT_TEXT)

TRANSACTION_TIMEOUT_CODE_PART = "TransactionTimedOut"   # Neo.ClientError.Transaction.TransactionTimedOut[ClientConfiguration]


class LinkReadBudgetExceeded(Exception):
    """The request's time is spent (or too little is left to start another query)."""


def budget_problem(budget_s: float = LINK_READ_BUDGET_S, retry_s: float = LINK_READ_MAX_RETRY_TIME_S,
                   delay_s: float = LINK_READ_RETRY_DELAY_S, acquire_s: float = LINK_READ_ACQUIRE_TIMEOUT_S,
                   jitter: float = LINK_READ_RETRY_JITTER, connect_s: Optional[float] = None) -> Optional[str]:
    """Boot check (design 38.1 g): acquire + retry window + the first retry delay at its jitter ceiling must fit the budget,
    and acquisition must exceed the connect timeout. None = fine; otherwise the reason."""
    from domain_registry import LINK_READ_CONNECTION_TIMEOUT_S
    connect_s = LINK_READ_CONNECTION_TIMEOUT_S if connect_s is None else connect_s
    if acquire_s <= connect_s:
        return f"LINK_READ_ACQUIRE_TIMEOUT_S {acquire_s}s must exceed LINK_READ_CONNECTION_TIMEOUT_S {connect_s}s"
    need = acquire_s + retry_s + delay_s * (1 + jitter)
    if need > budget_s:
        return (f"link-read caps do not fit the budget: acquire {acquire_s}s + retry {retry_s}s + delay {delay_s}s x (1+{jitter}) "
                f"= {need:.2f}s > LINK_READ_BUDGET_S {budget_s}s")
    return None


def require_valid_budget() -> None:
    """Called at Bento start: a wrong order fails loudly, never a silent default."""
    problem = budget_problem()
    if problem:
        raise RuntimeError(problem)


class LinkReadBudget:
    """One per link request. `query()` wraps text with the time left as the server-side transaction timeout."""

    def __init__(self, total_s: float = LINK_READ_BUDGET_S, min_start_s: float = LINK_READ_ACQUIRE_TIMEOUT_S,
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep,
                 rng: Callable[[], float] = random.random, max_retry_s: float = LINK_READ_MAX_RETRY_TIME_S,
                 retry_delay_s: float = LINK_READ_RETRY_DELAY_S, jitter: float = LINK_READ_RETRY_JITTER):
        self._clock = clock
        self._sleep, self._rng = sleep, rng
        self._max_retry_s, self._retry_delay_s, self._jitter = max_retry_s, retry_delay_s, jitter
        self._deadline = clock() + total_s
        self._min_start_s = min_start_s

    def remaining(self) -> float:
        return self._deadline - self._clock()

    def check(self) -> float:
        """Seconds left; raises when none are."""
        left = self.remaining()
        if left <= 0:
            raise LinkReadBudgetExceeded("link read budget spent")
        return left

    def query(self, text) -> Query:
        """`text` as a Query whose transaction timeout is the time left. No query starts below `min_start_s`
        remaining (it could not even acquire a connection)."""
        left = self.check()
        if left < self._min_start_s:
            raise LinkReadBudgetExceeded("too little link read budget left to start a query")
        return Query(text, timeout=left)

    def execute(self, driver, text, **params):
        """`driver.execute_query` with OUR retry (the link-read driver's own is off, its sleeps are jittered and unbounded by
        the budget). A retryable failure (an outage, an expired session, a transient error) sleeps 1 s, 2 s, ... (+-jitter) and
        tries again, only while the retry window (max_retry_s) and the remaining budget allow another delay AND a start
        (`min_start_s`); otherwise the last error is raised. Non-retryable errors (and timeouts) are raised at once."""
        retry_started = None
        attempt = 0
        while True:
            try:
                return driver.execute_query(self.query(text), **params)
            except LinkReadBudgetExceeded:
                raise
            except Exception as e:  # noqa: BLE001
                if not getattr(e, "is_retryable", lambda: False)():
                    raise
                now = self._clock()
                retry_started = now if retry_started is None else retry_started
                delay = self._retry_delay_s * (2 ** attempt) * (1 + self._jitter * (2 * self._rng() - 1))
                if (now - retry_started) + delay > self._max_retry_s or self.remaining() < delay + self._min_start_s:
                    raise
                self._sleep(delay)
                attempt += 1


def is_link_read_timeout(exc: BaseException) -> bool:
    """The budget ran out, a server transaction timeout fired, or pool acquisition timed out: a slow graph, not a
    confirmed pause. Checked BEFORE the outage test by the route (a transaction-timeout ClientError is not an outage)."""
    if isinstance(exc, TimeoutError):   # the Permify wait_for; only the exception itself, never a chained cause: a connect
        return True                     # timeout is OSError-chained ServiceUnavailable and stays a named 503 (R3-2)
    seen = set()
    e = exc
    while e is not None and id(e) not in seen:
        seen.add(id(e))
        if isinstance(e, (LinkReadBudgetExceeded, ConnectionAcquisitionTimeoutError)):
            return True
        if isinstance(e, ClientError) and TRANSACTION_TIMEOUT_CODE_PART in str(getattr(e, "code", "") or ""):
            return True
        e = e.__cause__ or e.__context__
    return False


def timeout_body() -> dict:
    return {"error": LINK_READ_TIMEOUT_TEXT, "error_code": LINK_READ_TIMEOUT_CODE}
