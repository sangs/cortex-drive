"""D-42 step 2 (review B3): share classification refuses an oversized request with the count; it never truncates.
    .venv/bin/python -m unittest tests.mcp_server.test_share_cap -v"""
import os
import sys
import unittest
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))
from expert_tools import _bounded_ids, TooManyNodeIds  # noqa: E402
from schema_guard import NODES_IN_TENANT_MAX_IDS  # noqa: E402


class ShareCapTest(unittest.TestCase):
    def test_within_limit_deduplicated(self):
        self.assertEqual(_bounded_ids(["a", "b", "a", "", None], 5), ["a", "b"])

    def test_over_limit_refused_with_count(self):
        with self.assertRaises(TooManyNodeIds) as ctx:
            _bounded_ids([f"n{i}" for i in range(NODES_IN_TENANT_MAX_IDS + 1)], NODES_IN_TENANT_MAX_IDS)
        self.assertEqual((ctx.exception.count, ctx.exception.limit), (NODES_IN_TENANT_MAX_IDS + 1, NODES_IN_TENANT_MAX_IDS))

    def test_no_silent_truncation_left_in_share_paths(self):
        src = open(os.path.join(ROOT, "src", "mcp_server", "expert_tools.py")).read()
        for fn in ("def nodes_in_tenant", "def share_roots"):
            body = src[src.index(fn): src.index("\n    def ", src.index(fn) + 10)]
            self.assertNotIn("[:NODES_IN_TENANT_MAX_IDS]", body, f"{fn} truncates silently")


if __name__ == "__main__":
    unittest.main()
