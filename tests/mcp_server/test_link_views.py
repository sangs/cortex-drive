"""
Share-link views (guest-access design 2026-12-01 §4; S2-100 A–C): profile_graph, graph_neighbourhood and
group_members, as a share link principal, against the live Neo4j under the test tenant only (cleaned up before and
after; no Permify writes, no OpenAI calls).

    .venv/bin/python -m unittest tests.mcp_server.test_link_views -v
"""
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

from tests.test_tenant import TEST_TENANT_ID, use_test_tenant, cleanup_test_tenant, count_test_tenant_nodes  # noqa: E402
use_test_tenant()

import os as _d37_os, sys as _d37_sys  # D-37: the shared env loader lives in src/mcp_server
_d37_dir = _d37_os.path.join(_d37_os.path.dirname(_d37_os.path.abspath(__file__)), '..', '..', 'src', 'mcp_server')
_d37_sys.path.append(_d37_dir) if _d37_dir not in _d37_sys.path else None
from local_env import load_dotenv  # noqa: E402  (.env + Secret Manager, local only)
load_dotenv(os.path.join(ROOT, ".env"))

from expert_tools import ExpertTools  # noqa: E402
from domain_registry import display_type  # noqa: E402

LINK = "share_link:00000000-0000-0000-0000-0000000d0021"
SCOPE = ["lv-person", "lv-cat", "lv-hack", "lv-proj", "lv-note", "lv-skill",
         "lv-doc", "lv-sec1", "lv-sec2", "lv-ref", "lv-snap"]   # lv-out is outside the link
# S3-7: a link sees PUBLIC/SYSTEM tiers only. TEST_TENANT_ID stands in for PUBLIC (link_visible_tenants below);
# lv-out lives in a second test tenant that stands in for an organization tier the guest must never see.
ORG_TENANT = "cortex-test-org"


@unittest.skipUnless(os.environ.get("NEO4J_URI"), "needs NEO4J_* in .env")
class LinkViewsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tools = ExpertTools(tenant_id=TEST_TENANT_ID)
        cleanup_test_tenant(cls.tools.driver)
        cleanup_test_tenant(cls.tools.driver, ORG_TENANT)
        with cls.tools.driver.session() as s:
            s.run("""
                CREATE (p:Person {tenant_id: $t, node_id: 'lv-person', name: 'Probe Person'})
                CREATE (c:Category {tenant_id: $t, node_id: 'lv-cat', name: 'Hackathons'})
                CREATE (h:Project:Hackathon:Embeddable {tenant_id: $t, node_id: 'lv-hack', name: 'Probe Hack', displayDate: '2026', startEpoch: 2, isPresent: false})
                CREATE (j:Embeddable:Project {tenant_id: $t, node_id: 'lv-proj', name: 'Probe Project', displayDate: '2025', startEpoch: 1, isPresent: false})
                CREATE (n:PreparatoryNote {tenant_id: $t, node_id: 'lv-note', name: 'Probe Note', text: 'secret'})
                CREATE (k:Skill {tenant_id: $t, node_id: 'lv-skill', name: 'Probe Skill'})
                CREATE (o:Project {tenant_id: $org, node_id: 'lv-out', name: 'Outside'})
                CREATE (p)-[:HAS_PORTFOLIO]->(c)-[:CONTAINS]->(h), (c)-[:CONTAINS]->(j)
                CREATE (j)-[:HAS_PRIVATE_NOTE]->(n), (j)-[:HAS_SKILL]->(k), (c)-[:CONTAINS]->(o)
                CREATE (d:DocumentSource {tenant_id: $t, node_id: 'lv-doc', name: 'Probe Paper'})
                CREATE (s2:Section {tenant_id: $t, node_id: 'lv-sec2', title: 'Results', order: 2})
                CREATE (s1:Section {tenant_id: $t, node_id: 'lv-sec1', title: 'Introduction', order: 1})
                CREATE (rf:ReferenceLink {tenant_id: $t, node_id: 'lv-ref', text: 'Code on GitHub', url: 'https://example.org/x'})
                CREATE (sn:SourceSnapshot {tenant_id: $t, node_id: 'lv-snap'})
                CREATE (d)-[:HAS_SECTION]->(s2), (d)-[:HAS_SECTION]->(s1), (d)-[:HAS_REFERENCE]->(rf), (d)-[:HAS_SNAPSHOT]->(sn)
            """, t=TEST_TENANT_ID, org=ORG_TENANT)

    @classmethod
    def tearDownClass(cls):
        cleanup_test_tenant(cls.tools.driver)
        cleanup_test_tenant(cls.tools.driver, ORG_TENANT)
        assert count_test_tenant_nodes(cls.tools.driver) == 0
        assert count_test_tenant_nodes(cls.tools.driver, ORG_TENANT) == 0
        cls.tools.close()

    def _as_link(self, allowed=SCOPE):
        t = ExpertTools.__new__(ExpertTools)
        t.driver, t.tenant_id, t.requesting_user_id, t.guest_share_anchor, t.allowed_ids = \
            self.tools.driver, TEST_TENANT_ID, LINK, "", allowed
        t.exclude_in_review_transfers = False
        t.link_visible_tenants = ["SYSTEM", "PUBLIC", TEST_TENANT_ID]   # S3-7: test tenant stands in for PUBLIC
        return t

    def test_profile_stays_in_scope_and_never_shows_notes(self):
        g = self._as_link().profile_graph("lv-person", 300)
        ids = {n["node_id"] for n in g["nodes"]}
        self.assertEqual(ids, {"lv-person", "lv-cat", "lv-hack", "lv-proj"})   # no note, no skill (expand only), no outside node
        self.assertEqual({n["node_id"]: n["type"] for n in g["nodes"]}["lv-hack"], "Hackathon")
        self.assertTrue(g["links"])

    def test_profile_respects_the_size_cap(self):
        self.assertEqual(len(self._as_link().profile_graph("lv-person", 2)["nodes"]), 2)

    def test_expand_one_hop_in_scope_without_notes(self):
        ids = {n["node_id"] for n in self._as_link().graph_neighbourhood("lv-proj", 30)["nodes"]}
        self.assertEqual(ids, {"lv-proj", "lv-cat", "lv-skill"})

    def test_expand_a_document_shows_its_parts_in_order_with_labels(self):
        # 2026-12-01 guest test: expand on a paper showed only unlabelled references and a snapshot.
        nodes = self._as_link().graph_neighbourhood("lv-doc", 30)["nodes"]
        self.assertEqual([n["node_id"] for n in nodes[1:3]], ["lv-sec1", "lv-sec2"])        # sections first, in order
        names = {n["node_id"]: n["name"] for n in nodes}
        self.assertEqual(names["lv-sec1"], "Introduction")
        self.assertEqual(names["lv-ref"], "Code on GitHub")                                   # label from text
        self.assertNotIn("lv-snap", names)                                                    # internal record hidden

    def test_neighbour_counts_are_as_the_link_sees(self):
        g = self._as_link().profile_graph("lv-person", 300)
        n = {x["node_id"]: x["neighbours"] for x in g["nodes"]}
        self.assertEqual(n["lv-proj"], 2)      # its category and skill; the note is never counted for a link
        self.assertEqual(n["lv-cat"], 3)       # person, hackathon, project; the outside node is not counted
        docs = {x["node_id"]: x["neighbours"] for x in self._as_link().graph_neighbourhood("lv-doc", 30)["nodes"]}
        self.assertEqual(docs["lv-doc"], 3)    # 2 sections + reference; snapshot hidden

    def test_expand_outside_the_link_returns_nothing(self):
        self.assertEqual(self._as_link().graph_neighbourhood("lv-out", 30)["nodes"], [])

    def test_members_newest_first_in_scope(self):
        m = self._as_link().group_members("lv-cat", 50)
        self.assertEqual([x["node_id"] for x in m], ["lv-hack", "lv-proj"])
        self.assertEqual(m[0]["type"], "Hackathon")

    def test_no_allowlist_changes_nothing_for_a_link(self):
        # S3-7: a link no longer depends on its Permify allowlist; with none (Permify down) it shows the same
        # public-tier view, and still never an organization item or a note.
        ids = lambda g: sorted(n.get("node_id") or n.get("id") for n in g["nodes"])
        without = self._as_link(None).profile_graph("lv-person", 300)
        self.assertEqual(ids(without), ids(self._as_link().profile_graph("lv-person", 300)))
        names = {n.get("name") for n in without["nodes"]}
        self.assertNotIn("Outside", names)
        self.assertNotIn("Probe Note", names)

    def test_display_type_precedence(self):
        self.assertEqual(display_type(["Project", "Hackathon", "Embeddable"]), "Hackathon")
        self.assertEqual(display_type(["Embeddable", "Project"]), "Project")
        self.assertEqual(display_type(["Embeddable", "Widget"]), "Widget")


if __name__ == "__main__":
    unittest.main()
