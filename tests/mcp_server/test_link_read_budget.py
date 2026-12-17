"""
Guest link-read budget (guest-grouped design §38.1, §38.9; D-109 option C). Fakes only: no Neo4j, Permify or Redis calls.

- the budget is one clock: each query gets the time left as its transaction timeout; none starts below `acquire` left;
- the caps are derived from config and the boot check fails on a wrong order;
- the link-read driver is its own pool with acquire / connect / retry caps; `connection_check` bounds acquisition;
- the link routes answer 504 `link_read_timeout` (pool acquisition, transaction timeout, Permify miss past the budget)
  and 503 `graph_unavailable` (a driver outage, including a connect timeout) INSIDE the budget; slow-but-in-budget stays 200;
- `/health` reports the budget and `graph_instance`; `neo4j` is pinned.

    .venv/bin/python -m unittest tests.mcp_server.test_link_read_budget -v
"""
import asyncio
import json
import os
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))
os.environ.setdefault("OPENAI_API_KEY", "test-key-not-used")

from neo4j.exceptions import ConnectionAcquisitionTimeoutError, Neo4jError, ServiceUnavailable  # noqa: E402

import domain_registry as reg  # noqa: E402
import link_read_budget as lrb  # noqa: E402
import neo4j_connection as nc  # noqa: E402
import cortex_os_mentalmodel_http_server as srv  # noqa: E402

LINK_USER = "share_link:00000000-0000-0000-0000-00000000d109"
ENV = {"NEO4J_URI": "neo4j+s://abc.databases.neo4j.io", "NEO4J_USERNAME": "u", "NEO4J_PASSWORD": "p", "NEO4J_TRUST": "certifi"}


def _server_error(code: str):
    """A server-side error with a Neo4j code, as the driver raises it (private hook; neo4j is pinned to 6.4.1)."""
    return Neo4jError._hydrate_neo4j(code=code, message="test")


class FakeClock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


class BudgetTest(unittest.TestCase):
    def test_query_gets_the_time_left_as_its_timeout(self):
        clock = FakeClock()
        budget = lrb.LinkReadBudget(total_s=9, min_start_s=3, clock=clock)
        self.assertEqual(budget.query("RETURN 1").timeout, 9)
        clock.now += 4
        q = budget.query("RETURN 1")
        self.assertAlmostEqual(q.timeout, 5)
        self.assertEqual(q.text, "RETURN 1")

    def test_no_query_starts_below_acquire_remaining(self):
        clock = FakeClock()
        budget = lrb.LinkReadBudget(total_s=9, min_start_s=3, clock=clock)
        clock.now += 6.5   # 2.5 s left < 3 s acquire
        with self.assertRaises(lrb.LinkReadBudgetExceeded):
            budget.query("RETURN 1")

    def test_spent_budget_raises(self):
        clock = FakeClock()
        budget = lrb.LinkReadBudget(total_s=9, clock=clock)
        clock.now += 9
        with self.assertRaises(lrb.LinkReadBudgetExceeded):
            budget.check()

    def test_timeout_classification(self):
        tx = _server_error("Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration")
        self.assertTrue(lrb.is_link_read_timeout(tx))
        self.assertTrue(lrb.is_link_read_timeout(ConnectionAcquisitionTimeoutError("pool")))
        self.assertTrue(lrb.is_link_read_timeout(lrb.LinkReadBudgetExceeded("x")))
        self.assertTrue(lrb.is_link_read_timeout(asyncio.TimeoutError()))
        other = _server_error("Neo.ClientError.Statement.SyntaxError")
        self.assertFalse(lrb.is_link_read_timeout(other))

    def test_connect_timeout_is_not_a_read_timeout(self):
        """R3-2: a connect timeout is a ServiceUnavailable chained from an OSError: it stays a named outage (503)."""
        try:
            try:
                raise TimeoutError("connect timed out")
            except TimeoutError as inner:
                raise ServiceUnavailable("Unable to retrieve routing information") from inner
        except ServiceUnavailable as exc:
            self.assertFalse(lrb.is_link_read_timeout(exc))
            self.assertTrue(srv.tool_errors.is_graph_outage(exc))


class BootCheckTest(unittest.TestCase):
    def test_constants_fit_the_budget(self):
        self.assertIsNone(lrb.budget_problem())
        # acquire + retry window + first delay at its +20 % jitter ceiling <= budget; Bento stays below the gateway's 12 s
        self.assertLessEqual(reg.LINK_READ_ACQUIRE_TIMEOUT_S + reg.LINK_READ_MAX_RETRY_TIME_S
                             + reg.LINK_READ_RETRY_DELAY_S * (1 + reg.LINK_READ_RETRY_JITTER), reg.LINK_READ_BUDGET_S)
        self.assertLess(reg.LINK_READ_BUDGET_S, 12)
        self.assertGreater(reg.LINK_READ_ACQUIRE_TIMEOUT_S, reg.LINK_READ_CONNECTION_TIMEOUT_S)   # acquisition covers the connect
        self.assertIn("must exceed", lrb.budget_problem(acquire_s=3, connect_s=3))

    def test_wrong_order_fails_and_names_the_sum(self):
        problem = lrb.budget_problem(budget_s=6)
        self.assertIn("LINK_READ_BUDGET_S", problem)
        with mock.patch.object(lrb, "budget_problem", return_value="boom"):
            with self.assertRaises(RuntimeError):
                lrb.require_valid_budget()

    def test_main_runs_the_boot_check(self):
        src = open(os.path.join(ROOT, "src", "mcp_server", "cortex_os_mentalmodel_http_server.py"), encoding="utf-8").read()
        self.assertIn("require_valid_budget()", src.split("def main()", 1)[1])


class RetryLoopTest(unittest.TestCase):
    """The budget's own retry (design 38.1): the driver's is off. Fake clock and sleep; no real waiting."""
    def _budget(self, **kw):
        clock = FakeClock()
        sleeps = []
        def sleep(d):
            sleeps.append(d)
            clock.now += d
        b = lrb.LinkReadBudget(total_s=kw.pop("total_s", 9), min_start_s=3.5, clock=clock, sleep=sleep, rng=kw.pop("rng", lambda: 0.5),
                               max_retry_s=4, retry_delay_s=1.0, jitter=0.2)
        return b, clock, sleeps

    def _driver(self, outcomes, clock=None, cost=0.0):
        calls = []
        def execute_query(query, **p):
            calls.append(query)
            if clock:
                clock.now += cost
            out = outcomes[min(len(calls) - 1, len(outcomes) - 1)]
            if isinstance(out, Exception):
                raise out
            return out
        return mock.MagicMock(execute_query=execute_query), calls

    def test_retries_a_retryable_failure_then_succeeds(self):
        b, clock, sleeps = self._budget()
        drv, calls = self._driver([ServiceUnavailable("routing"), "rows"])
        self.assertEqual(b.execute(drv, "RETURN 1"), "rows")
        self.assertEqual(len(calls), 2)
        self.assertAlmostEqual(sleeps[0], 1.0)   # rng 0.5 = no jitter

    def test_each_retry_gets_the_time_left_not_the_original_timeout(self):
        b, clock, sleeps = self._budget()
        drv, calls = self._driver([ServiceUnavailable("x"), "rows"], clock, cost=1.0)
        b.execute(drv, "RETURN 1")
        self.assertAlmostEqual(calls[0].timeout, 9)
        self.assertAlmostEqual(calls[1].timeout, 9 - 1.0 - 1.0 - 0.0, places=1)   # 1 s spent on the first try, 1 s delay

    def test_delay_jitter_stays_within_20_percent(self):
        for rng, expect in ((lambda: 0.0, 0.8), (lambda: 1.0, 1.2)):
            b, _c, sleeps = self._budget(rng=rng)
            drv, _calls = self._driver([ServiceUnavailable("x"), "rows"])
            b.execute(drv, "RETURN 1")
            self.assertAlmostEqual(sleeps[0], expect)

    def test_worst_case_total_stays_inside_the_budget(self):
        b, clock, sleeps = self._budget(rng=lambda: 1.0)
        drv, calls = self._driver([ServiceUnavailable("x")], clock, cost=3.5)   # every attempt burns the full acquire time
        with self.assertRaises(ServiceUnavailable):
            b.execute(drv, "RETURN 1")
        self.assertLessEqual(clock.now - 100.0, 9.0 + 1e-9)

    def test_stops_when_the_retry_window_or_remaining_time_is_short(self):
        b, clock, sleeps = self._budget(total_s=4.0)   # 4 s left < 1 s delay + 3.5 s min start
        drv, calls = self._driver([ServiceUnavailable("x"), "rows"])
        with self.assertRaises(ServiceUnavailable):
            b.execute(drv, "RETURN 1")
        self.assertEqual((len(calls), sleeps), (1, []))

    def test_non_retryable_errors_are_not_retried(self):
        b, _c, sleeps = self._budget()
        drv, calls = self._driver([_server_error("Neo.ClientError.Statement.SyntaxError")])
        with self.assertRaises(Neo4jError):
            b.execute(drv, "RETURN 1")
        drv2, calls2 = self._driver([ConnectionAcquisitionTimeoutError("pool")])
        with self.assertRaises(ConnectionAcquisitionTimeoutError):
            b.execute(drv2, "RETURN 1")
        self.assertEqual((len(calls), len(calls2), sleeps), (1, 1, []))

    def test_warm_link_pool_is_bounded_and_never_raises(self):
        self.assertFalse(nc.warm_link_read_driver(0.5))   # less than one acquire left: skipped
        drv = mock.MagicMock()
        with mock.patch.object(nc, "get_link_read_driver", return_value=drv):
            self.assertTrue(nc.warm_link_read_driver(10))
            drv.verify_connectivity.side_effect = ServiceUnavailable("x")
            self.assertFalse(nc.warm_link_read_driver(10))
        src = open(os.path.join(ROOT, "src", "mcp_server", "cortex_os_mentalmodel_http_server.py"), encoding="utf-8").read()
        self.assertIn("warm_link_read_driver(left)", src.split("def main()", 1)[1])
        self.assertIn("NEO4J_WARMUP_MAX_S - (time.monotonic() - warm_started)", src)   # inside the existing warm budget


class DriverTest(unittest.TestCase):
    def test_neo4j_is_pinned(self):
        reqs = open(os.path.join(ROOT, "requirements.txt"), encoding="utf-8").read().splitlines()
        self.assertIn("neo4j==6.4.1", [r.split("#")[0].strip() for r in reqs])

    def test_link_driver_has_all_three_caps(self):
        with mock.patch.dict(os.environ, ENV), mock.patch.object(nc.GraphDatabase, "driver") as drv:
            nc.close_driver()
            nc.get_link_read_driver()
        kw = drv.call_args.kwargs
        self.assertEqual(kw["connection_timeout"], reg.LINK_READ_CONNECTION_TIMEOUT_S)
        self.assertEqual(kw["max_transaction_retry_time"], reg.LINK_READ_DRIVER_RETRY_TIME_S)
        self.assertEqual(reg.LINK_READ_DRIVER_RETRY_TIME_S, 0)   # the driver's own (unbounded, jittered) retry is off
        self.assertEqual(kw["connection_acquisition_timeout"], reg.LINK_READ_ACQUIRE_TIMEOUT_S)
        nc.close_driver()

    def test_link_pool_is_separate_and_cached(self):
        with mock.patch.dict(os.environ, ENV), mock.patch.object(nc, "create_driver", side_effect=lambda **k: mock.MagicMock()):
            nc.close_driver()
            link = nc.get_link_read_driver()
            self.assertIs(nc.get_link_read_driver(), link)
            self.assertIsNot(nc.get_driver(), link)
            nc.close_driver()
            link.close.assert_called()

    def test_default_driver_keeps_driver_defaults(self):
        with mock.patch.dict(os.environ, ENV), mock.patch.object(nc.GraphDatabase, "driver") as drv:
            nc.create_driver()
        self.assertNotIn("connection_acquisition_timeout", drv.call_args.kwargs)
        self.assertNotIn("max_transaction_retry_time", drv.call_args.kwargs)

    def test_connection_check_bounds_acquisition(self):
        fake = mock.MagicMock()
        with mock.patch.object(nc, "create_driver", return_value=fake) as create:
            self.assertTrue(nc.connection_check(timeout_s=5)["ok"])
        create.assert_called_once_with(connection_timeout=5, connection_acquisition_timeout=5)
        fake.close.assert_called_once()

    def test_graph_instance_is_a_hash_without_the_host(self):
        with mock.patch.dict(os.environ, ENV):
            a = nc.graph_instance()
        with mock.patch.dict(os.environ, {**ENV, "NEO4J_URI": "neo4j+s://other.databases.neo4j.io"}):
            b = nc.graph_instance()
        self.assertTrue(a and a != b)
        self.assertNotIn("abc", a)
        with mock.patch.dict(os.environ, {"NEO4J_URI": ""}):
            self.assertEqual(nc.graph_instance(), "")   # unknown: the gateway sets no marker


class ExpertToolsDriverTest(unittest.TestCase):
    def _expert(self, **kw):
        from expert_tools import ExpertTools
        with mock.patch("expert_tools.OpenAI"):
            return ExpertTools(tenant_id="t", requesting_user_id=LINK_USER, **kw)

    def test_driver_parameter_and_default(self):
        fake = mock.MagicMock()
        self.assertIs(self._expert(driver=fake).driver, fake)
        with mock.patch("expert_tools.get_shared_driver", return_value="shared"):
            e = self._expert()
        self.assertEqual(e.driver, "shared")
        self.assertIsNone(e.budget)

    def test_budgeted_query_carries_a_transaction_timeout(self):
        fake = mock.MagicMock()
        e = self._expert(driver=fake, budget=lrb.LinkReadBudget(total_s=9))
        e._exec_query("MATCH (n) WHERE ({sec}) RETURN n LIMIT 1".replace("({sec})", "true"))
        sent = fake.execute_query.call_args.args[0]
        self.assertIsInstance(sent, lrb.Query)
        self.assertGreater(sent.timeout, 8)
        self.assertLessEqual(sent.timeout, 9)

    def test_unbudgeted_query_is_plain_text(self):
        fake = mock.MagicMock()
        e = self._expert(driver=fake)
        e._exec_query("MATCH (n) RETURN n LIMIT 1")
        self.assertIsInstance(fake.execute_query.call_args.args[0], str)


class _Fake:
    """Stand-in for ExpertTools in the handler: `behaviour` runs on every link method."""
    behaviour = staticmethod(lambda: {"nodes": [], "links": []})
    seen = []

    def __init__(self, **kw):
        _Fake.seen.append(kw)

    def close(self):
        pass

    def profile_graph(self, *a):
        return _Fake.behaviour()

    nodes_by_ids = group_members = graph_neighbourhood = node_adjacent = profile_graph

    def get_node_details(self, **kw):
        return json.dumps(_Fake.behaviour())


class HandlerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), srv.ToolHandler)
        cls.httpd.daemon_threads = True
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()

    def setUp(self):
        _Fake.seen = []
        _Fake.behaviour = staticmethod(lambda: {"nodes": [], "links": []})
        self.patches = [
            mock.patch.object(srv, "ExpertTools", _Fake),
            mock.patch.object(srv, "_redis", mock.MagicMock(get=mock.MagicMock(return_value="[]"))),
            mock.patch("neo4j_connection.get_link_read_driver", return_value="link-driver"),
            mock.patch.object(srv, "LinkReadBudget", lambda: lrb.LinkReadBudget(total_s=self.budget_s, min_start_s=0.05)),
        ]
        self.budget_s = 1.0
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def post(self, path, user=LINK_USER):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=b'{"node_id":"n1","node_ids":["n1"]}',
                                     headers={"x-tenant-id": "t", "x-user-id": user, "Content-Type": "application/json"})
        t0 = time.monotonic()
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read()), time.monotonic() - t0
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), time.monotonic() - t0

    def test_slow_but_within_budget_stays_live(self):
        _Fake.behaviour = staticmethod(lambda: (time.sleep(0.2), {"nodes": [], "links": []})[1])
        status, body, _ = self.post("/profile_graph")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"nodes": [], "links": []})
        kw = _Fake.seen[0]
        self.assertEqual(kw["driver"], "link-driver")
        self.assertIsInstance(kw["budget"], lrb.LinkReadBudget)

    def test_pool_acquisition_timeout_is_504_inside_the_budget(self):
        def boom():
            raise ConnectionAcquisitionTimeoutError("failed to obtain a connection from the pool within 3s (timeout)")
        _Fake.behaviour = staticmethod(boom)
        for path in ("/profile_graph", "/group_members", "/node_adjacent", "/graph_neighbourhood", "/nodes_by_ids", "/get_node_details"):
            status, body, took = self.post(path)
            self.assertEqual((path, status, body["error_code"]), (path, 504, "link_read_timeout"))
            self.assertLess(took, self.budget_s)

    def test_transaction_timeout_is_504(self):
        def boom():
            raise _server_error("Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration")
        _Fake.behaviour = staticmethod(boom)
        status, body, _ = self.post("/profile_graph")
        self.assertEqual((status, body["error_code"]), (504, "link_read_timeout"))

    def test_driver_outage_is_a_named_503_not_a_504(self):
        def boom():
            raise ServiceUnavailable("Unable to retrieve routing information")
        _Fake.behaviour = staticmethod(boom)
        for path in ("/profile_graph", "/nodes_by_ids", "/get_node_details"):
            status, body, _ = self.post(path)
            self.assertEqual((path, status, body["error_code"]), (path, 503, "graph_unavailable"))

    def test_connect_timeout_serviceunavailable_is_still_a_named_503(self):
        """R3-2: Bento cannot tell a slow Aura from a pause; it names it, and the gateway's bounded check decides."""
        def boom():
            try:
                raise TimeoutError("connect")
            except TimeoutError as inner:
                raise ServiceUnavailable("Unable to retrieve routing information") from inner
        _Fake.behaviour = staticmethod(boom)
        status, body, _ = self.post("/profile_graph")
        self.assertEqual((status, body["error_code"]), (503, "graph_unavailable"))

    def test_permify_miss_slower_than_the_budget_is_504_inside_the_budget(self):
        self.budget_s = 0.5
        srv._redis.get.return_value = None   # cache miss
        async def slow(_user):
            await asyncio.sleep(5)
        with mock.patch("permify_utils.list_viewable_node_ids", slow):
            status, body, took = self.post("/profile_graph", user="user_2abc")
        self.assertEqual((status, body["error_code"]), (504, "link_read_timeout"))
        self.assertLess(took, 2.0)

    def test_permify_none_with_budget_spent_is_504(self):
        self.budget_s = 0.3
        srv._redis.get.return_value = None
        async def failing(_user):
            await asyncio.sleep(0.4)
            return None   # permify_utils swallows errors and returns None
        with mock.patch("permify_utils.list_viewable_node_ids", failing):
            status, body, _ = self.post("/profile_graph", user="user_2abc")
        self.assertEqual((status, body["error_code"]), (504, "link_read_timeout"))

    def test_permify_none_with_budget_left_is_legacy_mode_not_an_error(self):
        srv._redis.get.return_value = None
        async def unconfigured(_user):
            return None
        with mock.patch("permify_utils.list_viewable_node_ids", unconfigured):
            status, _body, _ = self.post("/profile_graph", user="user_2abc")
        self.assertEqual(status, 200)

    def test_link_principal_makes_no_permify_call(self):
        """Its security clause is tier-only (ExpertTools._base_security_clause): the allowlist is never used, so no lookup."""
        srv._redis.get.return_value = None
        calls = []
        async def spy(user):
            calls.append(user)
            return ["x"]
        with mock.patch("permify_utils.list_viewable_node_ids", spy):
            for path in ("/profile_graph", "/nodes_by_ids", "/get_node_details", "/group_members"):
                status, _body, _ = self.post(path)
                self.assertEqual(status, 200, path)
        self.assertEqual(calls, [])
        self.assertEqual(_Fake.seen[0]["allowed_ids"], None)
        srv._redis.get.assert_not_called()   # not even the Redis copy

    def test_one_allowlist_cache_helper_with_a_named_ttl(self):
        src = open(os.path.join(ROOT, "src", "mcp_server", "cortex_os_mentalmodel_http_server.py"), encoding="utf-8").read()
        self.assertNotIn("_resolve_allowed_ids_budgeted", src)
        self.assertEqual(src.count("setex("), 1)
        self.assertNotIn("300", src.split("def _cache_allowlist", 1)[1].split("def _resolve", 1)[0])
        self.assertEqual(reg.PERMIFY_ALLOWLIST_CACHE_TTL_S, 300)

    def test_non_link_callers_keep_the_shared_pool_and_no_budget(self):
        status, _body, _ = self.post("/nodes_by_ids", user="user_2abc")
        self.assertEqual(status, 200)
        self.assertIsNone(_Fake.seen[0]["driver"])
        self.assertIsNone(_Fake.seen[0]["budget"])

    def test_health_reports_budget_and_graph_instance(self):
        with mock.patch.dict(os.environ, ENV):
            with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health", timeout=5) as r:
                body = json.loads(r.read())
            expected = nc.graph_instance()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["link_read_budget_s"], reg.LINK_READ_BUDGET_S)
        self.assertEqual(body["graph_instance"], expected)
        self.assertNotIn("databases.neo4j.io", json.dumps(body))


if __name__ == "__main__":
    unittest.main()
