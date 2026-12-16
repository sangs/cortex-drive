"""Shared with me (design 2026-12-11 Rev 3.1), offline: no Neo4j, no writes.
- the composition expansion helper builds the same MATCH share_roots always used (golden strings)
- nodes_by_ids refuses more than NODES_BY_IDS_MAX_IDS ids (TooManyNodeIds -> HTTP 413), never truncates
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
from schema_guard import (COMPOSITION_RELATIONSHIPS, NODES_BY_IDS_MAX_IDS, SHARE_INHERITANCE_MAX_DEPTH,  # noqa: E402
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
        self.assertEqual(t.queries[2][0], t._shared_view_query(count_only=True, hide_private=True), "total_nodes uses the same pruned expansion as shared_view, plus the recipient-equivalent private rule")
        self.assertIn("$private_labels", t.queries[2][0])
        from domain_registry import PRIVATE_LABELS
        self.assertEqual(t.queries[2][1]["private_labels"], list(PRIVATE_LABELS), "one registry constant")
        self.assertIn("labels(r)", t.queries[2][0], "applied at level 0 too")
        self.assertEqual(t.queries[2][0].count("$private_labels"), 1 + SHARE_INHERITANCE_MAX_DEPTH)
        self.assertNotIn("private_labels", t._shared_view_query(), "shared_view itself relies on the caller's own clause")
        self.assertNotIn("*0..", t.queries[2][0])

    def test_share_roots_with_no_parts_and_no_ids(self):
        t = stub()
        t.tenant_id = "T"
        self.assertEqual(t.share_roots([])["total_nodes"], 0)


class NodesByIdsBoundTest(unittest.TestCase):
    def test_over_limit_refused_not_truncated(self):
        t = stub()
        with self.assertRaises(TooManyNodeIds) as ctx:
            t.nodes_by_ids([f"n{i}" for i in range(NODES_BY_IDS_MAX_IDS + 1)])
        self.assertEqual(ctx.exception.limit, NODES_BY_IDS_MAX_IDS)
        self.assertEqual(t.queries, [], "no query runs for a refused request")

    def test_at_limit_runs_and_duplicates_collapse(self):
        t = stub()
        t.nodes_by_ids([f"n{i}" for i in range(NODES_BY_IDS_MAX_IDS)] + ["n0"])
        self.assertEqual(len(t.queries[0][1]["node_ids"]), NODES_BY_IDS_MAX_IDS)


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
            stub().shared_view([f"r{i}" for i in range(NODES_BY_IDS_MAX_IDS + 1)])

    def test_one_query_levels_no_path_enumeration(self):
        from schema_guard import SHARE_INHERITANCE_MAX_DEPTH
        t = stub([{"total": 1, "page": [FakeNode(node_id="n1", name="A")]}])
        out = t.shared_view(["r1", "r1"])
        self.assertEqual(len(t.queries), 1, "total and page come from ONE query")
        q, params = t.queries[0]
        self.assertEqual(params["roots"], ["r1"])
        self.assertEqual(params["limit"], SHARED_VIEW_MAX_NODES)
        # Path enumeration is rejected: no path variable, no variable-length pattern, no length(p).
        for bad in ("p =", "length(p)", "*0..", "*1..", "relationships(", "[*"):
            self.assertNotIn(bad, q)
        self.assertEqual(q.count("OPTIONAL MATCH"), SHARE_INHERITANCE_MAX_DEPTH, "levels are built ONCE (one MATCH per level)")
        self.assertEqual(q.count("SEC(r)"), 1, "roots: the caller must see them")
        self.assertEqual(q.count("SEC(c)"), SHARE_INHERITANCE_MAX_DEPTH, "the caller's security clause at EVERY level: a hidden part prunes its subtree")
        self.assertNotIn("SEC(d)", q)
        self.assertEqual(q.count("UNWIND ([x IN l0"), 2, "count and page read the already-bound lists (two CALLs)")
        self.assertIn("RETURN count(*) AS total", q)
        self.assertLess(q.index("LIMIT $limit"), q.index("collect(d) AS page"), "LIMIT before collect: never more than the cap is collected")
        self.assertNotIn("collect({", q, "no collected rows of the whole reach")
        self.assertIn("min(e.lvl) AS lvl", q)
        self.assertLess(q.index("ORDER BY lvl ASC"), q.index("LIMIT $limit"))
        for name in ("$roots", "$limit"):   # AP-2: every parameter is referenced in the query
            self.assertIn(name, q)
        self.assertEqual((len(out["nodes"]), out["total"], out["capped"]), (1, 1, False))

    def test_above_cap_reports_total_and_capped(self):
        t = stub([{"total": SHARED_VIEW_MAX_NODES + 40, "page": [FakeNode(node_id="n1", name="A")]}])
        out = t.shared_view(["r1"])
        self.assertTrue(out["capped"])
        self.assertEqual(out["total"], SHARED_VIEW_MAX_NODES + 40)

    def test_one_limit_for_bento_and_product_cap(self):
        self.assertEqual(NODES_BY_IDS_MAX_IDS, SHARED_VIEW_MAX_NODES)

    def test_no_silent_truncation_in_nodes_by_ids(self):
        src = open(os.path.join(ROOT, "src", "mcp_server", "expert_tools.py")).read()
        body = src[src.index("    def nodes_by_ids"): src.index("    def shared_view")]
        self.assertNotIn("[:NODES_BY_IDS_MAX_IDS]", body)


if __name__ == "__main__":
    unittest.main()
