"""
S2-104: one Permify lookup depth. The gateway's copy must equal schema_guard.PERMIFY_LOOKUP_DEPTH, deploy scripts
must read it (no literal depth), and the schema must keep can_view as one permission (depth cost 1 per level).

    .venv/bin/python -m unittest tests.ontology.test_permify_depth -v
"""
import os
import re
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

import schema_guard  # noqa: E402


def read(*p):
    with open(os.path.join(ROOT, *p), encoding="utf-8") as f:
        return f.read()


class PermifyDepthTest(unittest.TestCase):
    def test_depth_follows_share_limit(self):
        self.assertEqual(schema_guard.PERMIFY_LOOKUP_DEPTH, schema_guard.SHARE_INHERITANCE_MAX_DEPTH + 3)

    def test_gateway_copy_matches(self):
        m = re.search(r"const PERMIFY_LOOKUP_DEPTH = (\d+);", read("cortex-gateway", "utils", "authz_engine", "permify.js"))
        self.assertIsNotNone(m)
        self.assertEqual(int(m.group(1)), schema_guard.PERMIFY_LOOKUP_DEPTH)

    def test_deploy_scripts_use_one_value(self):
        for name in ("build-deploy-gateway.sh", "build-deploy-mcp.sh", "build-deploy-bento.sh", "build-deploy-worker.sh"):
            text = read("scripts", name)
            self.assertNotRegex(text, r"PERMIFY_MAX_DEPTH=\d", f"{name} hard-codes the depth")
            self.assertIn("PERMIFY_MAX_DEPTH=${PERMIFY_MAX_DEPTH}", text)
        self.assertIn("schema_guard.PERMIFY_LOOKUP_DEPTH", read("scripts", "cloud-env.sh"))

    def test_can_view_is_one_permission(self):
        schema = read("scripts", "permify", "authorization_schema.perm")
        self.assertNotRegex(schema, r"(?m)^\s*permission non_owner_view")
        self.assertRegex(schema, r"permission can_view\s*=\s*owner or \(\(tenant_viewer or shared_viewer or parent\.can_view\) and check_not_private\(is_private\)\)")


if __name__ == "__main__":
    unittest.main()
