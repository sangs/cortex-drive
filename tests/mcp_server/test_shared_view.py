"""Shared with me (design 2026-12-11 Rev 3.1), offline: no Neo4j, no writes.
- the composition expansion helper builds the same MATCH share_roots always used (golden strings)
- nodes_by_ids refuses more than NODES_IN_TENANT_MAX_IDS ids (TooManyNodeIds -> HTTP 413), never truncates
- shared_view: roots bounded, caller's security clause on root and part, cap + total + capped, no result when no roots

    .venv/bin/python -m unittest tests.mcp_server.test_shared_view -v"""
import os
import sys
import types
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))
os.environ.setdefault("OPENAI_API_KEY", "offline-test")
from expert_tools import ExpertTools, TooManyNodeIds  # noqa: E402
from schema_guard import (COMPOSITION_RELATIONSHIPS, NODES_IN_TENANT_MAX_IDS, SHARE_INHERITANCE_MAX_DEPTH,  # noqa: E402
                          SHARED_VIEW_MAX_NODES)

RELS = "|".join(COMPOSITION_RELATIONSHIPS)


def stub(records=None):
    """An ExpertTools with no driver: records every query it is asked to run."""
    t = object.__new__(ExpertTools)
    t.queries = []

    def exec_query(q, **params):
        t.queries.append((q, params))
        return types.SimpleNamespace(records=records if records is not None else [])
    t._exec_query = exec_query
    t._get_security_clause = lambda alias: f"SEC({alias})"
    t._security_params = lambda: {"allowed": ["x"]}
    t._with_neighbour_counts = lambda nodes: nodes
    t._links_between = lambda ids: []
    return t


class CompositionReachTest(unittest.TestCase):
    def test_golden_patterns_unchanged_for_share_roots(self):
        d = SHARE_INHERITANCE_MAX_DEPTH
        self.assertEqual(ExpertTools._composition_reach("a", "c", 1), f"(a)-[:{RELS}*1..{d}]->(c)")
        self.assertEqual(ExpertTools._composition_reach("r", "d", 0), f"(r)-[:{RELS}*0..{d}]->(d)")
        self.assertEqual(ExpertTools._composition_reach("r", "d", 0, "p"), f"p = (r)-[:{RELS}*0..{d}]->(d)")

    def test_share_roots_queries_use_the_helper_patterns(self):
        d = SHARE_INHERITANCE_MAX_DEPTH
        t = stub()
        rows = [{"node_id": i, "in_tenant": True, "by_owner": True} for i in ("a", "b")]
        answers = [types.SimpleNamespace(records=rows), types.SimpleNamespace(records=[]),
                   types.SimpleNamespace(records=[{"total": 7}])]
        t._exec_query = lambda q, **p: (t.queries.append((q, p)), answers.pop(0))[1]
        t.tenant_id = "T"
        out = t.share_roots(["a", "b"], owner_id="me")
        self.assertEqual(out["roots"], ["a", "b"])
        self.assertEqual(out["total_nodes"], 7)
        self.assertIn(f"MATCH (a)-[:{RELS}*1..{d}]->(c) WHERE", t.queries[1][0])
        self.assertIn(f"MATCH (r)-[:{RELS}*0..{d}]->(d) WHERE", t.queries[2][0])

    def test_share_roots_with_no_parts_and_no_ids(self):
        t = stub()
        t.tenant_id = "T"
        self.assertEqual(t.share_roots([])["total_nodes"], 0)


class NodesByIdsBoundTest(unittest.TestCase):
    def test_over_limit_refused_not_truncated(self):
        t = stub()
        with self.assertRaises(TooManyNodeIds) as ctx:
            t.nodes_by_ids([f"n{i}" for i in range(NODES_IN_TENANT_MAX_IDS + 1)])
        self.assertEqual(ctx.exception.limit, NODES_IN_TENANT_MAX_IDS)
        self.assertEqual(t.queries, [], "no query runs for a refused request")

    def test_at_limit_runs_and_duplicates_collapse(self):
        t = stub()
        t.nodes_by_ids([f"n{i}" for i in range(NODES_IN_TENANT_MAX_IDS)] + ["n0"])
        self.assertEqual(len(t.queries[0][1]["node_ids"]), NODES_IN_TENANT_MAX_IDS)


class FakeNode(dict):
    labels = ["Section"]
    element_id = "4:x:1"


class SharedViewTest(unittest.TestCase):
    def test_cap_is_the_decided_500(self):
        self.assertEqual(SHARED_VIEW_MAX_NODES, 500)

    def test_empty_roots_no_query(self):
        t = stub()
        self.assertEqual(t.shared_view([]), {"nodes": [], "links": [], "total": 0, "capped": False})
        self.assertEqual(t.queries, [])

    def test_too_many_roots_refused(self):
        with self.assertRaises(TooManyNodeIds):
            stub().shared_view([f"r{i}" for i in range(NODES_IN_TENANT_MAX_IDS + 1)])

    def _two_step(self, total, page):
        t = stub()
        answers = [types.SimpleNamespace(records=[{"total": total}]), types.SimpleNamespace(records=[{"d": n} for n in page])]
        t._exec_query = lambda q, **p: (t.queries.append((q, p)), answers.pop(0))[1]
        return t

    def test_security_clause_on_root_and_part_and_params_present(self):
        t = self._two_step(1, [FakeNode(node_id="n1", name="A")])
        out = t.shared_view(["r1", "r1"])
        for q, params in t.queries:
            self.assertIn("SEC(r)", q)
            self.assertIn("SEC(d)", q)
            self.assertEqual(params["roots"], ["r1"])
            self.assertNotIn("p =", q, "no path variable (per-path blow-up)")
        self.assertIn("count(DISTINCT d)", t.queries[0][0])
        q, params = t.queries[1]
        self.assertLess(q.index("LIMIT $limit"), q.index("RETURN d"), "limit applied before anything is collected")
        self.assertNotIn("collect(", q)
        self.assertEqual(params["limit"], SHARED_VIEW_MAX_NODES)
        for name in ("$roots", "$limit"):   # AP-2: every parameter is referenced in the query
            self.assertIn(name, q)
        self.assertEqual((len(out["nodes"]), out["total"], out["capped"]), (1, 1, False))

    def test_above_cap_reports_total_and_capped(self):
        t = self._two_step(SHARED_VIEW_MAX_NODES + 40, [FakeNode(node_id="n1", name="A")])
        out = t.shared_view(["r1"])
        self.assertTrue(out["capped"])
        self.assertEqual(out["total"], SHARED_VIEW_MAX_NODES + 40)

    def test_no_silent_truncation_in_nodes_by_ids(self):
        src = open(os.path.join(ROOT, "src", "mcp_server", "expert_tools.py")).read()
        body = src[src.index("    def nodes_by_ids"): src.index("    def shared_view")]
        self.assertNotIn("[:NODES_IN_TENANT_MAX_IDS]", body)


if __name__ == "__main__":
    unittest.main()
