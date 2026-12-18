"""A7-M3: only http(s) URLs may be stored as ReferenceLinks. Offline: no Neo4j, no network.

    .venv/bin/python -m unittest tests.ingestion.test_link_url_safety     (or pytest)
"""
import contextlib
import io
import os
import sys
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "src", "mcp_server"))
os.environ.setdefault("TENANT_ID", "test-tenant")

from schema_guard import ALLOWED_LINK_URL_SCHEMES, ReferenceLinkNode, is_safe_link_url, validate_upsert  # noqa: E402

UNSAFE = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd",
          "vbscript:x", "//evil.example/x", "/relative/path", "", "   ", "https:///nohost", "ftp://host/x", None]
SAFE = ["http://example.com", "https://example.com/a?b=c#d", " HTTPS://Example.com/x "]


class LinkUrlSafety(unittest.TestCase):
    def test_unsafe_urls_rejected(self):
        for url in UNSAFE:
            with self.subTest(url=url):
                self.assertFalse(is_safe_link_url(url))

    def test_http_urls_accepted(self):
        for url in SAFE:
            with self.subTest(url=url):
                self.assertTrue(is_safe_link_url(url))

    def test_allowed_schemes_are_http_https_only(self):
        self.assertEqual(ALLOWED_LINK_URL_SCHEMES, ("http", "https"))

    def test_reference_link_node_fails_loudly_on_unsafe_url(self):
        with self.assertRaises(Exception):
            validate_upsert("ReferenceLink", {"tenant_id": "test-tenant", "text": "x", "url": "javascript:alert(1)"})
        ok = ReferenceLinkNode(tenant_id="test-tenant", text="x", url="https://example.com")
        self.assertEqual(ok.url, "https://example.com")

    def test_ingestion_drops_unsafe_links_with_a_log(self):
        try:
            from ingestion_engine import IngestionEngine
        except ImportError as e:   # BAML client not installed in this environment
            self.skipTest(str(e))
        links = [SimpleNamespace(url="https://good.example/a", text="a"), SimpleNamespace(url="javascript:alert(1)", text="b"),
                 SimpleNamespace(url=None, text="c")]
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            kept = IngestionEngine._http_links(links)
        self.assertEqual([l.url for l in kept], ["https://good.example/a"])
        self.assertEqual(buf.getvalue().count("ReferenceLink dropped"), 2)
        self.assertEqual(IngestionEngine._http_links(None), [])


if __name__ == "__main__":
    unittest.main()
