"""
S3-7 (security/guest-links-public-only-design-2026-12-05.md §1.3 step 1, §1.10): a share-link principal sees PUBLIC and
built-in SYSTEM content only, whatever its roots or Permify allowlist say. Members, collaborators and the owner are
unchanged.

    .venv/bin/python -m unittest tests.mcp_server.test_link_public_only -v
"""
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

from local_env import load_dotenv  # noqa: E402
load_dotenv()
from tests.test_tenant import TEST_TENANT_ID, use_test_tenant, cleanup_test_tenant, count_test_tenant_nodes  # noqa: E402
use_test_tenant()
from expert_tools import ExpertTools  # noqa: E402
from schema_guard import VISIBLE_TO_EVERYONE_TENANTS  # noqa: E402

LINK = "share_link:00000000-0000-0000-0000-0000000000s7"
MEMBER = "user_link_public_only_member"


def bare(**kw):
    """An ExpertTools without a database connection, for clause/param checks."""
    t = ExpertTools.__new__(ExpertTools)
    t.tenant_id, t.requesting_user_id, t.allowed_ids = TEST_TENANT_ID, kw.get("user"), kw.get("allowed")
    t.guest_share_anchor = kw.get("anchor")
    t.exclude_in_review_transfers = False
    return t


class ClauseTest(unittest.TestCase):
    def test_link_clause_is_tier_only(self):
        t = bare(user=LINK, allowed=["org-node"])
        clause = t._get_security_clause("n")
        self.assertIn("n.tenant_id IN $everyone_tenants", clause)
        self.assertNotIn("$allowed_ids", clause)
        self.assertEqual(t._security_params(), {"everyone_tenants": list(VISIBLE_TO_EVERYONE_TENANTS)})

    def test_legacy_anchor_guest_is_tier_only(self):
        t = bare(user="someone", allowed=["org-node"], anchor="org-node")
        self.assertNotIn("$allowed_ids", t._get_security_clause("n"))

    def test_member_unchanged(self):
        t = bare(user=MEMBER, allowed=["a"])
        self.assertIn("$allowed_ids", t._get_security_clause("n"))
        self.assertNotIn("everyone_tenants", t._security_params())


@unittest.skipUnless(os.environ.get("NEO4J_URI"), "needs NEO4J_* in .env")
class LiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tools = ExpertTools(tenant_id=TEST_TENANT_ID)
        cleanup_test_tenant(cls.tools.driver)
        with cls.tools.driver.session() as s:
            s.run("CREATE (:ShareProbe {tenant_id: $t, node_id: 's7-org', name: 'Org item', owner_id: $m})",
                  t=TEST_TENANT_ID, m=MEMBER)
            rec = s.run("MATCH (n) WHERE n.tenant_id = 'PUBLIC' AND n.node_id IS NOT NULL RETURN n.node_id AS id LIMIT 1").single()
        cls.public_id = rec["id"] if rec else None

    @classmethod
    def tearDownClass(cls):
        cleanup_test_tenant(cls.tools.driver)
        assert count_test_tenant_nodes(cls.tools.driver) == 0
        cls.tools.close()

    def _ids(self, who, allowed, ids):
        t = ExpertTools(tenant_id=TEST_TENANT_ID, requesting_user_id=who, allowed_ids=allowed)
        try:
            return sorted(n["node_id"] for n in t.nodes_by_ids(ids)["nodes"])
        finally:
            t.close()

    def test_link_never_sees_org_item_even_if_allowlisted(self):
        ids = ["s7-org"] + ([self.public_id] if self.public_id else [])
        got = self._ids(LINK, ids, ids)
        self.assertNotIn("s7-org", got)
        if self.public_id:
            self.assertIn(self.public_id, got)

    def test_member_with_the_same_allowlist_still_sees_it(self):
        self.assertIn("s7-org", self._ids(MEMBER, ["s7-org"], ["s7-org"]))


if __name__ == "__main__":
    unittest.main()
