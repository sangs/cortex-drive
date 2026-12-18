"""
T1 (documents/security/permify-service-authentication.md §7): PERMIFY_API_TOKEN is a local override only.
Locally it is sent; on Cloud Run (K_SERVICE / CLOUD_RUN_JOB set) it is ignored and the service's own identity
token from the metadata server is sent instead. No network: the metadata server is faked.

    .venv/bin/python -m unittest tests.mcp_server.test_permify_auth -v
"""
import asyncio
import os
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

from authz_engine import permify as permify_utils  # noqa: E402

OVERRIDE = "local-override-token"
METADATA_TOKEN = "metadata-identity-token"


class _FakeResponse:
    text = METADATA_TOKEN

    def raise_for_status(self):
        return None


class _FakeClient:
    """Stands in for httpx.AsyncClient talking to the GCP metadata server."""
    calls = 0

    def __init__(self, *a, **k):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def get(self, url, params=None, headers=None):
        _FakeClient.calls += 1
        assert "metadata.google.internal" in url
        assert headers == {"Metadata-Flavor": "Google"}
        return _FakeResponse()


def _headers(env: dict) -> dict:
    base = {k: v for k, v in os.environ.items() if k not in ("K_SERVICE", "CLOUD_RUN_JOB", "PERMIFY_API_TOKEN")}
    base.update(env, PERMIFY_API_URL="https://permify.example")
    with mock.patch.dict(os.environ, base, clear=True), \
            mock.patch.object(permify_utils.httpx, "AsyncClient", _FakeClient):
        return asyncio.run(permify_utils._get_headers())


class PermifyAuthTest(unittest.TestCase):
    def setUp(self):
        _FakeClient.calls = 0
        permify_utils._override_warned = False

    def test_local_override_is_sent(self):
        h = _headers({"PERMIFY_API_TOKEN": OVERRIDE})
        self.assertEqual(h["Authorization"], f"Bearer {OVERRIDE}")
        self.assertEqual(_FakeClient.calls, 0, "no metadata call locally")

    def test_local_without_override_sends_no_token(self):
        self.assertNotIn("Authorization", _headers({}))

    def test_cloud_run_service_ignores_override(self):
        with self.assertLogs(permify_utils.__name__, level="WARNING") as logs:
            h = _headers({"PERMIFY_API_TOKEN": OVERRIDE, "K_SERVICE": "cortex-mcp"})
        self.assertEqual(h["Authorization"], f"Bearer {METADATA_TOKEN}")
        self.assertEqual(_FakeClient.calls, 1)
        self.assertTrue(any("ignored on Cloud Run" in m for m in logs.output))
        self.assertFalse(any(OVERRIDE in m for m in logs.output), "token value never logged")

    def test_cloud_run_job_ignores_override(self):
        with self.assertLogs(permify_utils.__name__, level="WARNING"):
            h = _headers({"PERMIFY_API_TOKEN": OVERRIDE, "CLOUD_RUN_JOB": "cortex-ingest-worker"})
        self.assertEqual(h["Authorization"], f"Bearer {METADATA_TOKEN}")

    def test_cloud_run_without_override_unchanged(self):
        h = _headers({"K_SERVICE": "cortex-bento"})
        self.assertEqual(h["Authorization"], f"Bearer {METADATA_TOKEN}")

    def test_warning_logged_once(self):
        with self.assertLogs(permify_utils.__name__, level="WARNING") as logs:
            _headers({"PERMIFY_API_TOKEN": OVERRIDE, "K_SERVICE": "cortex-mcp"})
            _headers({"PERMIFY_API_TOKEN": OVERRIDE, "K_SERVICE": "cortex-mcp"})
        self.assertEqual(sum("ignored on Cloud Run" in m for m in logs.output), 1)


if __name__ == "__main__":
    unittest.main()
