"""
D-37: the one environment loader (`src/mcp_server/local_env.py`). No network and no real gcloud: subprocess is faked.

    .venv/bin/python -m unittest tests.mcp_server.test_local_env -v
"""
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src" / "mcp_server"))

import local_env  # noqa: E402

FAKE_SECRETS = {"SECRET_A": "value-a", "SECRET_B": "value-b"}


def _fake_run(calls, fail=()):
    def run(cmd, capture_output, text, timeout):
        calls.append(cmd)
        name = next(a.split("=", 1)[1] for a in cmd if a.startswith("--secret="))
        if name in fail or name not in FAKE_SECRETS:
            return subprocess.CompletedProcess(cmd, 1, "", "NOT_FOUND")
        return subprocess.CompletedProcess(cmd, 0, FAKE_SECRETS[name], "")
    return run


class LocalEnvTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.conf = Path(self.tmp.name) / "secrets.conf"
        self.conf.write_text("# comment\nENV_A=SECRET_A\n\nENV_B = SECRET_B  # trailing\n")
        clean = {k: v for k, v in os.environ.items()
                 if k not in ("ENV_A", "ENV_B", "K_SERVICE", "CLOUD_RUN_JOB", "CORTEX_LOCAL_SECRETS")}
        clean["PROJECT_ID"] = "test-project"
        self.env = mock.patch.dict(os.environ, clean, clear=True)
        self.env.start()
        local_env._filled = False

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def _fill(self, calls, fail=()):
        with mock.patch.object(local_env.subprocess, "run", _fake_run(calls, fail)):
            return local_env.fill_from_secret_manager(self.conf)

    def test_conf_parsing(self):
        self.assertEqual(local_env.conf_entries(self.conf), [("ENV_A", "SECRET_A"), ("ENV_B", "SECRET_B")])

    def test_fills_missing_values(self):
        calls = []
        self.assertEqual(self._fill(calls), ["ENV_A", "ENV_B"])
        self.assertEqual((os.environ["ENV_A"], os.environ["ENV_B"]), ("value-a", "value-b"))
        self.assertIn("--project=test-project", calls[0])

    def test_never_replaces_existing_values(self):
        os.environ["ENV_A"] = "from-dotenv"
        calls = []
        self.assertEqual(self._fill(calls), ["ENV_B"])
        self.assertEqual(os.environ["ENV_A"], "from-dotenv")
        self.assertEqual(len(calls), 1, "only the missing secret is read")

    def test_all_or_nothing(self):
        calls = []
        with self.assertLogs(local_env.__name__, level="WARNING") as logs:
            self.assertEqual(self._fill(calls, fail=("SECRET_B",)), [])
        self.assertNotIn("ENV_A", os.environ, "nothing set when any read fails")
        self.assertIn("ENV_B", logs.output[0])
        self.assertFalse(any("value-a" in m for m in logs.output), "values never logged")

    def test_skipped_on_cloud_run_service_and_job(self):
        for var in ("K_SERVICE", "CLOUD_RUN_JOB"):
            with mock.patch.dict(os.environ, {var: "x"}):
                calls = []
                self.assertEqual(self._fill(calls), [])
                self.assertEqual(calls, [], f"no gcloud call when {var} is set")

    def test_opt_out(self):
        with mock.patch.dict(os.environ, {"CORTEX_LOCAL_SECRETS": "off"}):
            calls = []
            self.assertEqual(self._fill(calls), [])
            self.assertEqual(calls, [])

    def test_gcloud_missing_is_a_warning_not_a_crash(self):
        def boom(*a, **k):
            raise FileNotFoundError("gcloud")
        with mock.patch.object(local_env.subprocess, "run", boom), self.assertLogs(local_env.__name__, "WARNING"):
            self.assertEqual(local_env.fill_from_secret_manager(self.conf), [])

    def test_project_id_from_cloud_env(self):
        del os.environ["PROJECT_ID"]
        self.assertEqual(local_env.project_id(), "cortex-drive-496915")

    def test_cloud_env_value_reads_literals_only(self):
        self.assertEqual(local_env.cloud_env_value("REGION"), "us-central1")
        # interpolated values ("${PROJECT_ID}") are not literals: "" rather than an unexpanded string
        self.assertEqual(local_env.cloud_env_value("GATEWAY_SA"), "")
        self.assertEqual(local_env.cloud_env_value("NO_SUCH_SETTING"), "")

    def test_load_dotenv_keeps_dotenv_semantics(self):
        d = Path(self.tmp.name) / "proj"
        (d / "sub").mkdir(parents=True)
        (d / ".env").write_text("ENV_A=from-file\nENV_B=from-file\n")
        os.environ["ENV_B"] = "already-set"
        with mock.patch.object(local_env, "fill_from_secret_manager", return_value=[]):
            self.assertTrue(local_env.load_dotenv(d / ".env"))
            self.assertEqual(os.environ["ENV_A"], "from-file")
            self.assertEqual(os.environ["ENV_B"], "already-set", "override=False keeps the environment")
            local_env.load_dotenv(d / ".env", override=True)
            self.assertEqual(os.environ["ENV_B"], "from-file", "override=True lets .env win")

    def test_search_starts_from_the_calling_file(self):
        d = Path(self.tmp.name) / "proj"
        (d / "deep" / "er").mkdir(parents=True)
        (d / ".env").write_text("ENV_A=found-upward\n")
        self.assertEqual(local_env._find_dotenv_from(d / "deep" / "er"), str(d / ".env"))
        self.assertEqual(local_env._find_dotenv_from(Path(self.tmp.name)), "", "nothing above: empty, no fallback")

    def test_secret_manager_step_runs_once_per_process(self):
        with mock.patch.object(local_env, "fill_from_secret_manager", return_value=[]) as fill:
            local_env.load_dotenv(stream=None, dotenv_path="")
            local_env.load_dotenv(stream=None, dotenv_path="")
        self.assertEqual(fill.call_count, 1)


class ContractTest(unittest.TestCase):
    """No Python file may load .env except through local_env (D-37)."""

    def test_no_direct_dotenv_load_dotenv_import(self):
        pattern = re.compile(r"^\s*from\s+dotenv\s+import\s+.*\bload_dotenv\b|^\s*import\s+dotenv\b|dotenv\.load_dotenv\(",
                             re.MULTILINE)
        offenders = []
        for base in ("scripts", "src", "tests"):
            for path in (ROOT / base).rglob("*.py"):
                if "__pycache__" in path.parts or path.name == "local_env.py":
                    continue
                if pattern.search(path.read_text(errors="ignore")):
                    offenders.append(str(path.relative_to(ROOT)))
        self.assertEqual(offenders, [], "use `from local_env import load_dotenv` (D-37)")

    def test_shell_and_python_read_the_same_list(self):
        sh = (ROOT / "scripts" / "load-gcp-secrets.sh").read_text()
        self.assertIn("scripts/config/local-gcp-secrets.conf", sh)
        self.assertEqual(local_env.SECRETS_CONF, ROOT / "scripts" / "config" / "local-gcp-secrets.conf")
        self.assertTrue(local_env.conf_entries(), "the real config lists at least one secret")


if __name__ == "__main__":
    unittest.main()


class CertifiRootsTest(unittest.TestCase):
    """2026-12-09: local TLS uses certifi's roots (macOS lacks Aura's SSL.com 2022 root); never on Cloud Run."""

    def setUp(self):
        self._saved = {k: os.environ.get(k) for k in ("SSL_CERT_FILE", "K_SERVICE", "CLOUD_RUN_JOB")}
        for k in self._saved:
            os.environ.pop(k, None)

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_local_sets_certifi(self):
        import certifi
        import local_env
        self.assertEqual(local_env.use_certifi_roots(), certifi.where())
        self.assertEqual(os.environ["SSL_CERT_FILE"], certifi.where())

    def test_explicit_setting_respected(self):
        import local_env
        os.environ["SSL_CERT_FILE"] = "/custom/roots.pem"
        self.assertIsNone(local_env.use_certifi_roots())
        self.assertEqual(os.environ["SSL_CERT_FILE"], "/custom/roots.pem")

    def test_never_on_cloud_run(self):
        import local_env
        os.environ["K_SERVICE"] = "cortex-mcp"
        self.assertIsNone(local_env.use_certifi_roots())
        self.assertNotIn("SSL_CERT_FILE", os.environ)
