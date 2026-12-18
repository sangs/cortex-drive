"""
Guest L4 (retro review 2026-12-15): get_node_details applies the security clause to the referenced ReferenceLink,
Technology and Person matches (as it already does for the node, its notes and the degree count), and every $param in
the query is passed (AP-2). Offline: _exec_query is replaced, no database is touched.

    .venv/bin/python -m unittest tests.mcp_server.test_node_details_security -v
"""
import os
import re
import sys
import unittest
from types import SimpleNamespace

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

from expert_tools import ExpertTools  # noqa: E402

LINK = "share_link:00000000-0000-0000-0000-0000000000l4"


def captured_query(user, allowed=None):
    t = ExpertTools.__new__(ExpertTools)
    t.tenant_id, t.requesting_user_id, t.allowed_ids = "org_test", user, allowed
    t.guest_share_anchor = None
    t.exclude_in_review_transfers = False
    seen = {}

    def fake_exec(query, **kwargs):
        seen["query"], seen["params"] = query, kwargs
        return SimpleNamespace(records=[])   # "not found": the method returns before any further read

    t._exec_query = fake_exec
    t.get_node_details(node_id="n1")
    return seen["query"], seen["params"]


def optional_match_block(query, alias):
    """The text of the OPTIONAL MATCH that binds `alias`, up to the next OPTIONAL MATCH / WITH."""
    m = re.search(r"OPTIONAL MATCH [^\n]*\(%s:\w+\)(.*?)(?=OPTIONAL MATCH|\n\s*WITH )" % alias, query, re.S)
    assert m, f"no OPTIONAL MATCH for {alias}"
    return m.group(0)


class NodeDetailsSecurityTest(unittest.TestCase):
    def test_link_principal_clause_on_ref_tech_person(self):
        query, params = captured_query(LINK)
        for alias in ("ref", "tech", "person", "note"):
            block = optional_match_block(query, alias)
            self.assertIn(f"{alias}.tenant_id IN $everyone_tenants", block, f"{alias} match lacks the security clause")
        self.assertIn("everyone_tenants", params)

    def test_member_clause_on_ref_tech_person(self):
        query, params = captured_query("user_member", allowed=["a"])
        for alias in ("ref", "tech", "person"):
            self.assertIn(f"{alias}.node_id IN $allowed_ids", optional_match_block(query, alias))
        self.assertIn("allowed_ids", params)

    def test_details_accept_element_id_or_node_id(self):
        """Expand-ON link: the page sends the elementId; get_node_details must match it like the node_id UUID."""
        query, params = captured_query(LINK)
        self.assertIn("n.node_id = $node_id", query)   # captured_query asks by a UUID-style id

    def test_every_param_is_referenced_and_passed(self):
        for user, allowed in ((LINK, None), ("user_member", ["a"]), ("", None)):
            query, params = captured_query(user, allowed)
            used = set(re.findall(r"\$(\w+)", query))
            self.assertEqual(used - set(params), set(), f"query uses params that are not passed ({user!r})")
            self.assertEqual(set(params) - used, set(), f"orphaned params passed but unused ({user!r})")


class NodeAdjacentTest(unittest.TestCase):
    """Guest L1: node_adjacent is an exact edge check, as the caller, with every $param used and passed (AP-2)."""

    def run_adjacent(self, user, records, node_id="n1"):
        t = ExpertTools.__new__(ExpertTools)
        t.tenant_id, t.requesting_user_id, t.allowed_ids = "org_test", user, None
        t.guest_share_anchor = None
        t.exclude_in_review_transfers = False
        seen = {}

        def fake_exec(query, **kwargs):
            seen["query"], seen["params"] = query, kwargs
            return SimpleNamespace(records=records)

        t._exec_query = fake_exec
        return t.node_adjacent(node_id, ["a", "a", "b"]), seen

    def test_results_and_params(self):
        result, seen = self.run_adjacent(LINK, [{"node_id": "u1", "element_id": "4:e:1", "in_view": False, "adjacent": True}])
        self.assertEqual(result, {"visible": True, "in_view": False, "adjacent": True, "node_id": "u1"})
        self.assertEqual(seen["params"]["candidates"], ["a", "b"])
        used = set(re.findall(r"\$(\w+)", seen["query"]))
        self.assertEqual(used, set(seen["params"]))
        self.assertIn("c.tenant_id IN $everyone_tenants", seen["query"])
        self.assertIn("m.tenant_id IN $everyone_tenants", seen["query"])

    def test_invisible_node(self):
        result, _ = self.run_adjacent(LINK, [])
        self.assertEqual(result, {"visible": False, "in_view": False, "adjacent": False, "node_id": None})

    def test_node_without_node_id_answers_with_its_element_id(self):
        result, _ = self.run_adjacent(LINK, [{"node_id": None, "element_id": "4:e:9", "in_view": True, "adjacent": False}])
        self.assertEqual(result["node_id"], "4:e:9")

    def test_ambiguous_match_picks_the_best_row_and_warns(self):
        import io, contextlib
        buf = io.StringIO()
        rows = [{"node_id": "best", "element_id": "4:e:1", "in_view": True, "adjacent": True},
                {"node_id": "other", "element_id": "4:e:2", "in_view": False, "adjacent": False}]
        with contextlib.redirect_stdout(buf):
            result, seen = self.run_adjacent(LINK, rows)
        self.assertEqual(result["node_id"], "best")
        self.assertIn("matched more than one node", buf.getvalue())
        self.assertIn("ORDER BY in_view DESC, edges DESC", seen["query"])   # in_view and adjacency come from the SAME node row
        self.assertIn("LIMIT 2", seen["query"])

    def test_either_id_form_selects_the_node_with_one_seekable_predicate(self):
        """The page may send the Neo4j elementId or the node_id UUID; exactly one form is used (no OR), keeping index seeks."""
        _, uuid_q = self.run_adjacent(LINK, [], node_id="71d3da73-0000-4000-8000-000000000001")
        _, eid_q = self.run_adjacent(LINK, [], node_id="4:a90eaf7d-022e-4717-affe-f53c867f3b8f:26")
        self.assertIn("c.node_id = $id AND", uuid_q["query"])
        self.assertNotIn("elementId(c) = $id", uuid_q["query"])
        self.assertIn("elementId(c) = $id AND", eid_q["query"])
        self.assertNotIn("c.node_id = $id", eid_q["query"])
        self.assertNotIn(" OR elementId(c) = $id", eid_q["query"])
        self.assertIn("m.node_id IN $candidates OR elementId(m) IN $candidates", eid_q["query"])
        for q in (uuid_q, eid_q):
            self.assertEqual(set(re.findall(r"\$(\w+)", q["query"])), set(q["params"]))   # AP-2


class IdMatchTest(unittest.TestCase):
    def test_predicate_chooses_one_form(self):
        t = ExpertTools.__new__(ExpertTools)
        self.assertEqual(t._id_pred("c", "71d3da73-0000-4000-8000-000000000001"), "c.node_id = $id")
        self.assertEqual(t._id_pred("g", "4:a90eaf7d-022e-4717-affe-f53c867f3b8f:26"), "elementId(g) = $id")
        self.assertEqual(t._id_pred("n", "4:a:1", "node_id"), "elementId(n) = $node_id")
        self.assertEqual(t._id_pred("n", None, "node_id"), "n.node_id = $node_id")


if __name__ == "__main__":
    unittest.main()
