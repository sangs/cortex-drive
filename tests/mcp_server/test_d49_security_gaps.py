"""
D-49 (2026-12-10): security gaps found by the area 1b consumer inventory. Every node a query touches, counts or
returns must pass the viewer's filter — not only the anchor or the path end. Live on the test tenant.

    .venv/bin/python -m unittest tests.mcp_server.test_d49_security_gaps -v
"""
import json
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

MEMBER = "user_d49_member"
SEEN = ["d49-ep", "d49-topic-ok", "d49-concept-ok", "d49-ref-ok", "d49-end"]   # what the member may see


@unittest.skipUnless(os.environ.get("NEO4J_URI"), "needs NEO4J_* in .env")
class D49Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tools = ExpertTools(tenant_id=TEST_TENANT_ID)
        cleanup_test_tenant(cls.tools.driver)
        with cls.tools.driver.session() as s:
            s.run("""
              CREATE (e:Episode {tenant_id:$t, node_id:'d49-ep', name:'D49 Episode', number: 9049, link:'https://example.org/ep'})
              CREATE (tok:Topic {tenant_id:$t, node_id:'d49-topic-ok', name:'Graph topic'})
              CREATE (tno:Topic {tenant_id:$t, node_id:'d49-topic-hidden', name:'Hidden topic'})
              CREATE (cok:Concept {tenant_id:$t, node_id:'d49-concept-ok', name:'Graphwalk', description:'visible concept'})
              CREATE (cno:Concept {tenant_id:$t, node_id:'d49-concept-hidden', name:'Graphsecret', description:'SECRET concept text'})
              CREATE (rok:ReferenceLink {tenant_id:$t, node_id:'d49-ref-ok', url:'https://example.org/ok', text:'okref'})
              CREATE (rno:ReferenceLink {tenant_id:$t, node_id:'d49-ref-hidden', url:'https://example.org/secretref', text:'secretref'})
              CREATE (mid:Concept {tenant_id:$t, node_id:'d49-mid-hidden', name:'Hidden middle'})
              CREATE (endn:Concept {tenant_id:$t, node_id:'d49-end', name:'Visible end'})
              CREATE (e)-[:HAS_TOPIC]->(tok), (e)-[:HAS_TOPIC]->(tno)
              CREATE (e)-[:COVERS_CONCEPT]->(cok), (e)-[:COVERS_CONCEPT]->(cno)
              CREATE (e)-[:HAS_REFERENCE]->(rok), (e)-[:HAS_REFERENCE]->(rno)
              CREATE (e)-[:COVERS_CONCEPT]->(mid)-[:RELATED_TO]->(endn)
            """, t=TEST_TENANT_ID)

    @classmethod
    def tearDownClass(cls):
        cleanup_test_tenant(cls.tools.driver)
        assert count_test_tenant_nodes(cls.tools.driver) == 0
        cls.tools.close()

    def member(self):
        return ExpertTools(tenant_id=TEST_TENANT_ID, requesting_user_id=MEMBER, allowed_ids=list(SEEN))

    def test_concept_lookup_never_returns_hidden_concept(self):
        out = json.dumps(json.loads(self.member().find_episodes_by_concept("graphsecret graphwalk")))
        self.assertIn("Graphwalk", out)
        self.assertNotIn("SECRET concept text", out)
        self.assertNotIn("Graphsecret", out)

    def test_reference_lookup_never_returns_hidden_reference(self):
        self.assertEqual(json.loads(self.member().find_episodes_by_reference("secretref")), [])
        self.assertTrue(json.loads(self.member().find_episodes_by_reference("okref")))

    def test_statistics_count_only_visible(self):
        stats = json.loads(self.member().get_episode_statistics())
        self.assertEqual((stats["total_topics"], stats["total_reference_links"]), (1, 1))

    def test_cluster_context_never_returns_hidden_intermediate(self):
        raw = self.member().get_cluster_context(node_id="d49-ep", depth=2)
        self.assertNotIn("d49-mid-hidden", raw)
        self.assertNotIn("Hidden middle", raw)
        self.assertNotIn("d49-ref-hidden", raw)
        self.assertNotIn("secretref", raw)

    def test_owner_still_sees_everything(self):
        owner = ExpertTools(tenant_id=TEST_TENANT_ID)   # internal/owner-equivalent: whole tenant
        self.assertIn("Graphsecret", json.dumps(json.loads(owner.find_episodes_by_concept("graphsecret"))))


if __name__ == "__main__":
    unittest.main()
