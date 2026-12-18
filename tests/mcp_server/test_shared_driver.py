"""
Shared Neo4j driver and warm-up (cold-start fix, 2026-11-12).
- every ExpertTools in a process uses one driver; close() releases the instance, never the shared pool;
- warm_neo4j() opens the pool (live) and gives up after its limit when Neo4j is unreachable (never hangs startup);
- Bento serves requests concurrently; MCP, Bento and the gateway warm up before they start listening.

    .venv/bin/python -m unittest tests.mcp_server.test_shared_driver -v
"""
import os
import sys
import time
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))
import os as _d37_os, sys as _d37_sys  # D-37: the shared env loader lives in src/mcp_server
_d37_dir = _d37_os.path.join(_d37_os.path.dirname(_d37_os.path.abspath(__file__)), '..', '..', 'src', 'mcp_server')
_d37_sys.path.append(_d37_dir) if _d37_dir not in _d37_sys.path else None
from local_env import load_dotenv  # noqa: E402  (.env + Secret Manager, local only)
load_dotenv(os.path.join(ROOT, ".env"))
import expert_tools  # noqa: E402


class SharedDriverTest(unittest.TestCase):
    def test_one_driver_per_process_and_close_keeps_it(self):
        a = expert_tools.ExpertTools(tenant_id="t1")
        b = expert_tools.ExpertTools(tenant_id="t2", requesting_user_id="u")
        self.assertIs(a.driver, b.driver)
        shared = a.driver
        a.close()
        self.assertIsNone(a.driver)
        self.assertIs(expert_tools.get_shared_driver(), shared, "closing one instance never closes the pool")
        b.close()

    def test_warmup_gives_up_when_unreachable(self):
        import neo4j_connection   # warm-up lives in the connection factory since S2-79 (2026-11-16)
        with mock.patch.object(neo4j_connection, "get_driver") as g:
            g.return_value.verify_connectivity.side_effect = OSError("down")
            with mock.patch.object(neo4j_connection.time, "sleep", lambda s: None):
                t0 = time.monotonic()
                self.assertFalse(expert_tools.warm_neo4j(max_seconds=0.2))
                self.assertLess(time.monotonic() - t0, 5)

    @unittest.skipUnless(os.environ.get("NEO4J_URI"), "needs NEO4J_* in .env")
    def test_warmup_opens_the_pool(self):
        self.assertTrue(expert_tools.warm_neo4j(max_seconds=20))

    def test_servers_warm_before_serving(self):
        bento = open(os.path.join(ROOT, "src", "mcp_server", "cortex_os_mentalmodel_http_server.py")).read()
        mcp = open(os.path.join(ROOT, "src", "mcp_server", "cortex_os_mentalmodel_server_sse.py")).read()
        gw = open(os.path.join(ROOT, "cortex-gateway", "index.js")).read()
        self.assertIn("ThreadingHTTPServer(server_address", bento)
        self.assertLess(bento.index("warm_neo4j()"), bento.index("serve_forever()"))
        self.assertLess(mcp.rindex("warm_neo4j()"), mcp.index("asyncio.run(_serve(port))"))
        self.assertIn("warmUp().finally(() => app.listen(port", gw)
        for svc in ("gateway", "bento", "mcp"):
            script = open(os.path.join(ROOT, "scripts", f"build-deploy-{svc}.sh")).read()
            # D-39 (2026-12-09): the minimum comes from one setting in cloud-env.sh, never a literal; MCP stays warm.
            self.assertRegex(script, r'--min-instances "\$\{(SERVICE|MCP)_MIN_INSTANCES\}"')
        env = open(os.path.join(ROOT, "scripts", "cloud-env.sh")).read()
        self.assertIn('export MCP_MIN_INSTANCES="${MCP_MIN_INSTANCES:-1}"', env)
        self.assertIn('export SERVICE_MIN_INSTANCES="${SERVICE_MIN_INSTANCES:-0}"', env)
        for svc in ("gateway", "bento", "mcp"):
            script = open(os.path.join(ROOT, "scripts", f"build-deploy-{svc}.sh")).read()
            # Found 2026-11-12: a comment inside the continued `gcloud run deploy` command ended it and silently dropped
            # --min-instances and every flag after it. No comment line may sit inside the command.
            start = script.index(f"gcloud run deploy cortex-{svc}")
            end = script.index("\n\n", start)
            command = script[start:end]
            self.assertFalse([l for l in command.splitlines() if l.strip().startswith("#")], f"comment inside {svc} deploy")
            self.assertTrue(all(l.rstrip().endswith("\\") for l in command.splitlines()[:-1] if l.strip()),
                            f"{svc}: every line but the last continues the command")
            # S2-84 / RV-15 part 1: each service runs as its own least-privilege account, never the default one.
            sa_var = {"gateway": "GATEWAY_SA", "bento": "BENTO_SA", "mcp": "MCP_SA"}[svc]
            self.assertIn(f'--service-account "${{{sa_var}', command)
            # Candidate mode comes from the one shared helper (no copies).
            self.assertIn('source "${REPO}/scripts/deploy-candidate.sh"', script)
            self.assertIn(f"gcloud run deploy cortex-{svc} ${{CANDIDATE_FLAGS}}", command)
            self.assertNotIn('CANDIDATE_FLAGS="--no-traffic', script)
        env = open(os.path.join(ROOT, "scripts", "cloud-env.sh")).read()
        self.assertIn('export GATEWAY_SA="cortex-gateway@${PROJECT_ID}.iam.gserviceaccount.com"', env)
        # RV-15 part 1 / S2-87: ingestion runs as the dedicated invoker, never the default Compute account (Editor).
        self.assertIn('export INGEST_INVOKER_SA="cortex-ingest-invoker@${PROJECT_ID}.iam.gserviceaccount.com"', env)
        self.assertIn('export DOCUMENT_INGEST_INVOKER_SA="${INGEST_INVOKER_SA}"', env)
        self.assertNotIn("developer.gserviceaccount.com", env, "no service runs as the default Compute account")
        # RV-15 part 2: the UI and Permify (with permify-migrate) run as their own accounts too.
        ui = open(os.path.join(ROOT, "scripts", "build-deploy-ui.sh")).read()
        self.assertIn('--service-account "${UI_SA', ui[ui.index("gcloud run deploy cortex-ui"):])
        permify = open(os.path.join(ROOT, "scripts", "build-deploy-permify.sh")).read()
        self.assertIn('SERVICE_ACCOUNT="${PERMIFY_SA:?', permify)
        self.assertNotIn("developer.gserviceaccount.com", permify)
        self.assertIn('--image "$PERMIFY_IMAGE" --service-account "$SERVICE_ACCOUNT"', permify, "migrate job: same digest, same account")
        self.assertIn('source "${REPO:?run: source scripts/cloud-env.sh}/scripts/deploy-candidate.sh"', permify)
        for name in ("UI_SA", "PERMIFY_SA"):
            self.assertIn(f"export {name}=", env)
        # RV-15 part 3: every image build runs as cortex-build@ through the one shared BUILD_FLAGS (no copies).
        self.assertIn('export BUILD_SA="cortex-build@${PROJECT_ID}.iam.gserviceaccount.com"', env)
        flags = open(os.path.join(ROOT, "scripts", "build-flags.sh")).read()
        self.assertIn("--service-account projects/", flags)
        self.assertIn("--gcs-log-dir gs://", flags)
        import glob, re
        for path in sorted(glob.glob(os.path.join(ROOT, "scripts", "*.sh"))):
            text = open(path).read()
            if os.path.basename(path) in ("deploy-gcp.sh", "deploy-toolbox-gcp.sh"):   # legacy, marked; no live service
                self.assertIn("RV-15 (2026-11-17)", text)
                continue
            for line in re.findall(r"^[^#\n]*gcloud builds submit.*$", text, re.M):
                self.assertIn("${BUILD_FLAGS}", line, f"{os.path.basename(path)}: build without the build account")
                self.assertIn('source "${REPO}/scripts/build-flags.sh"', text)


if __name__ == "__main__":
    unittest.main()


class ToolsOffEventLoopTest(unittest.TestCase):
    """Every MCP tool runs its Neo4j work off the event loop (2026-11-12): a synchronous `return expert.x(...)` in an
    async tool body blocks every other connection while it runs."""

    def test_no_tool_calls_expert_on_the_event_loop(self):
        import re
        src = open(os.path.join(ROOT, "src", "mcp_server", "cortex_os_mentalmodel_server_sse.py")).read()
        blocking = re.findall(r"^        return (?:json\.dumps\()?expert\.\w+\(", src, re.M)
        self.assertEqual(blocking, [], "tool bodies must use asyncio.to_thread(expert.method, ...)")

    def test_thread_pool_sized_before_serving(self):
        src = open(os.path.join(ROOT, "src", "mcp_server", "cortex_os_mentalmodel_server_sse.py")).read()
        self.assertIn("set_default_executor(", src)
        self.assertIn("asyncio.run(_serve(port))", src)
