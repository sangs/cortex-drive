"""P1 scripts (scripts/spicedb/provision.sh, scripts/build-deploy-spicedb.sh) against a STUB gcloud/docker on PATH: no cloud call is made.
The stub (tests/scripts/gcloud_stub.py) logs every call as `R <args>` (read) or `M <args>` (mutating), records stdin of mutating calls, answers reads
from STUB_EXISTING and from live-state JSON files (the registry-conformant state unless a test changes it) with the real gcloud NOT_FOUND messages."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts", "lib"))
import gcloud_stub  # noqa: E402
import cloud_sql_budget as csb  # noqa: E402
PROJECT, REGION = "stub-project", "us-central1"
CONF = open(os.path.join(ROOT, "scripts", "config", "spicedb.conf"), encoding="utf-8").read()

def conf(name):
    m = re.search(r'^%s="?([^"\n#]*)"?' % name, CONF, re.M)
    return m.group(1).strip()


REAL_REGISTRY = os.path.join(ROOT, "scripts", "config", "cloud-sql-clients.conf")
REGISTRY_INSTANCE = re.search(r"^instance (\S+)", open(REAL_REGISTRY).read(), re.M).group(1)


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.bin = os.path.join(self.dir, "bin")
        gcloud_stub.install(self.bin)
        # a copy of the real registry (tests that change a number edit this copy)
        self.registry = os.path.join(self.dir, "clients.conf")
        shutil.copy(REAL_REGISTRY, self.registry)
        self.live = gcloud_stub.Live(self.dir, csb.load_registry(REAL_REGISTRY))
        self.addCleanup(shutil.rmtree, self.dir, True)

    def run_script(self, script, *args, existing="", **env):
        e = {**os.environ, "PATH": self.bin + os.pathsep + os.environ["PATH"], "STUB_DIR": self.dir, "STUB_EXISTING": existing,
             "PROJECT_ID": PROJECT, "REGION": REGION, "REGISTRY": f"{REGION}-docker.pkg.dev/{PROJECT}/cortex-images", "REPO": ROOT,
             "PYTHON": sys.executable, "CLOUD_SQL_CLIENTS_CONF": self.registry, "SPICEDB_SQL_OP_POLL_S": "0", "SPICEDB_LOCKDOWN_PROXY_WAIT_S": "0", "SPICEDB_DB_LOCKDOWN_DONE": "1"}
        e.update({k: str(v) for k, v in env.items()})
        if not os.path.exists(os.path.join(self.dir, "live")):   # the registry-conformant live state, unless the test set its own
            self.live.target(spicedb="service" in existing.split(","))
        for k in [k for k, v in e.items() if v == "UNSET"]:
            del e[k]
        return subprocess.run(["bash", os.path.join(ROOT, script), *args], capture_output=True, text=True, env=e, cwd=ROOT,
                              stdin=subprocess.DEVNULL, timeout=60)

    def log(self):
        f = os.path.join(self.dir, "log")
        return open(f).read().splitlines() if os.path.exists(f) else []

    def mutating(self):
        return [l for l in self.log() if l.startswith("M ")]

    def captured(self):
        return "".join(open(os.path.join(self.dir, f)).read() for f in sorted(os.listdir(self.dir)) if f.startswith("stdin-"))

    def stdins(self):
        return [open(os.path.join(self.dir, f)).read() for f in sorted(os.listdir(self.dir)) if f.startswith("stdin-")]


class ProvisionTest(Base):
    S = "scripts/spicedb/provision.sh"
    ALL = None

    def all_existing(self, *more):
        return ",".join(["sa", "role", f"secret:{conf('SPICEDB_PSK_SECRET')}", f"secret:{conf('SPICEDB_URI_SECRET')}", "db", "user", "secretiam", "job", *more])

    def test_dry_run_is_the_default_and_makes_no_mutating_call(self):
        for args in ((), ("--dry-run",)):
            p = self.run_script(self.S, *args)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertEqual(self.mutating(), [], "dry run changed something")
            self.assertIn("DRY RUN", p.stdout)
            self.assertIn("[plan] create service account", p.stdout)
            os.remove(os.path.join(self.dir, "log"))

    def test_apply_creates_in_order_and_the_user_goes_through_the_admin_api(self):
        p = self.run_script(self.S, "--apply")
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        order = [next(i for i, c in enumerate(m) if frag in c) for frag in (
            "iam service-accounts create", "add-iam-policy-binding stub-project", f"secrets create {conf('SPICEDB_PSK_SECRET')}",
            f"sql databases create {conf('SPICEDB_DB')}", f"secrets create {conf('SPICEDB_URI_SECRET')}", "-X POST",
            f"secrets add-iam-policy-binding {conf('SPICEDB_URI_SECRET')}")]
        self.assertEqual(order, sorted(order), m)
        self.assertFalse(any("sql users create" in c or "--password" in c for c in m), "no gcloud call carries a password")
        post = next(c for c in m if "-X POST" in c)
        self.assertIn(f"/instances/{REGISTRY_INSTANCE}/users", post)
        self.assertTrue(any(l.startswith("R curl -sS --fail-with-body -X GET") and "/operations/op-1" in l for l in self.log()), "the operation is polled")
        uri_bindings = [c for c in m if f"add-iam-policy-binding {conf('SPICEDB_URI_SECRET')}" in c]
        self.assertEqual(len(uri_bindings), 1)
        self.assertIn(f"serviceAccount:{conf('SPICEDB_SA_ID')}@", uri_bindings[0])
        callers = conf("SPICEDB_CALLER_SA_IDS").split()
        psk_bindings = [c for c in m if f"add-iam-policy-binding {conf('SPICEDB_PSK_SECRET')}" in c]
        self.assertEqual(len(psk_bindings), 1 + len(callers))
        self.assertFalse(any("run services add-iam-policy-binding" in c for c in m))
        self.assertIn("deferred", p.stdout)

    def test_existing_resources_are_skipped_and_invoker_bindings_made_when_the_service_exists(self):
        p = self.run_script(self.S, "--apply", existing=self.all_existing("service"))
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        self.assertEqual([c for c in m if "run services add-iam-policy-binding" not in c], [])
        inv = [c for c in m if "run services add-iam-policy-binding" in c]
        self.assertEqual(len(inv), len(conf("SPICEDB_CALLER_SA_IDS").split()))
        self.assertTrue(all(f"--role {conf('SPICEDB_INVOKER_ROLE')}" in c and conf("SPICEDB_SERVICE") in c for c in inv))
        self.run_script(self.S, "--apply", existing=self.all_existing("service", "invokeriam"))
        self.assertEqual(len(self.mutating()), len(inv), "a full re-run changes nothing more")

    def test_the_password_is_never_in_any_argv_log_or_output(self):
        p = self.run_script(self.S, "--apply")
        out = p.stdout + p.stderr
        log = "\n".join(self.log())
        secrets = [s.strip() for s in self.stdins() if s.strip()]
        uri = next(s for s in secrets if s.startswith("postgresql://"))
        pw = uri.split(":", 2)[2].split("@")[0]
        self.assertEqual(len(pw), int(conf("SPICEDB_DB_PASSWORD_LENGTH")))
        self.assertIn(pw, self.captured(), "the password reached the API body")
        for hay, what in ((out, "output"), (log, "stub argv log")):
            self.assertNotIn(pw, hay, what)
            for s in secrets:
                self.assertNotIn(s, hay, what)
        self.assertIn('"password"', self.captured())
        self.assertIn("Authorization: Bearer stub-token-TOKENVALUE", self.captured())
        self.assertNotIn("TOKENVALUE", out + log, "the access token is not in an argument or output either")
        self.assertEqual({f for f in os.listdir(self.dir) if not f.startswith("stdin-")}, {"bin", "log", "clients.conf", "live", "docker-ran", "lockdown-stdin", "lockdown-env-count"}, "nothing is written to disk but the stub's files")

    def test_secret_without_user_recovers_from_the_secret_and_user_without_secret_fails_loudly(self):
        p = self.run_script(self.S, "--apply", existing="sa,role,db,user")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("password is unknown", p.stderr)
        self.setUp()
        p = self.run_script(self.S, "--apply", existing=self.all_existing().replace(",user", ""))
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("PWFROMSECRET", self.captured())
        self.assertNotIn("PWFROMSECRET", p.stdout + p.stderr + "\n".join(self.log()))

    def test_an_admin_api_operation_error_fails_loudly(self):
        p = self.run_script(self.S, "--apply", STUB_OP_ERROR="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("finished with an error", p.stderr)

    def test_a_failing_step_stops_the_script(self):
        p = self.run_script(self.S, "--apply", STUB_FAIL="secrets create")
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(any("-X POST" in l for l in self.mutating()), "nothing runs after the failure")

    def test_any_probe_error_other_than_not_found_aborts_instead_of_reading_as_absent(self):
        for frag in ("sql users list", "secrets describe", "sql databases list", "iam service-accounts list", "projects get-iam-policy"):
            for mode in ("--dry-run", "--apply"):
                self.setUp()
                p = self.run_script(self.S, mode, STUB_FORBIDDEN=frag)
                self.assertNotEqual(p.returncode, 0, f"{frag} {mode}")
                self.assertIn("PERMISSION_DENIED", p.stderr)
                self.assertIn("other than a proven NOT_FOUND", p.stderr)
                self.assertEqual(self.mutating(), [], f"{frag} {mode}: nothing is created on a probe error")

    def test_teardown_and_the_required_lockdown_step_are_printed(self):
        p = self.run_script(self.S)
        t = p.stdout.split("=== TEARDOWN")[1]
        for frag in (f"run services delete {conf('SPICEDB_SERVICE')}", f"run jobs delete {conf('SPICEDB_MIGRATE_JOB')}",
                     f"secrets delete {conf('SPICEDB_URI_SECRET')}", f"secrets delete {conf('SPICEDB_PSK_SECRET')}",
                     f"sql databases delete {conf('SPICEDB_DB')}", f"sql users delete {conf('SPICEDB_DB_USER')}",
                     "remove-iam-policy-binding", f"service-accounts delete {conf('SPICEDB_SA_ID')}@", "artifacts docker images delete"):
            self.assertIn(frag, t)
        self.assertIn("REQUIRED P1 STEP", p.stdout)
        for sql in ("ALTER DATABASE spicedb OWNER TO spicedb;", "REVOKE cloudsqlsuperuser FROM spicedb;"):
            self.assertIn(sql, p.stdout)
        text = open(os.path.join(ROOT, "scripts/spicedb/provision.sh")).read()
        self.assertIn("single-user operator machine", text)

    def test_run_order_in_the_header_puts_migrate_before_deploy(self):
        h = open(os.path.join(ROOT, "scripts/spicedb/provision.sh")).read().split("set -euo")[0]
        self.assertLess(h.index("lockdown.sql"), h.index("build-deploy-spicedb.sh"))
        self.assertIn("migrate", h)

    def test_no_name_is_inline_in_the_scripts(self):
        text = "".join(open(os.path.join(ROOT, f)).read() for f in ("scripts/spicedb/provision.sh", "scripts/build-deploy-spicedb.sh", "scripts/spicedb/sql_user.sh"))
        stripped = re.sub(r"(?m)(^|\s)#[^\n]*", "", text)
        for name in ("cortex-spicedb", "spicedb-migrate", "spicedb-datastore-uri", "spicedb-preshared-key", "cortex-openfga-db", "roles/cloudsql.client",
                     "sha256:9ea6", "--ingress all", "--max-retries 0", "python3", "rand -base64 36"):
            self.assertNotIn(name, stripped, f"{name} must come from the config files")

    # ---- D-87 (2026-12-18): guards, migrate job, alerts as data, exit checks ----------------------------------------------------------------
    def over_budget(self):
        self.live.target()
        self.live.service("cortex-gateway", [("gw-1", 100, None, 5)])   # 5 x K 2 against a registry of 2: the guard refuses

    def test_dry_run_reports_the_guards_the_migrate_job_and_the_alert_data(self):
        p = self.run_script(self.S)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.mutating(), [])
        for frag in (f"{conf('SPICEDB_SERVICE')} is registered in the Cloud SQL client registry", f"{conf('SPICEDB_MIGRATE_JOB')} is registered",
                     "image pinned by digest", "Cloud SQL budget guard passes", f"create and execute the migrate job at", conf("SPICEDB_DIGEST"),
                     "alert policies present as data in scripts/alerts.json: " + conf("SPICEDB_ALERT_POLICIES").split("#")[0].strip().replace("|", ", ")):
            self.assertIn(frag, p.stdout)

    def test_apply_refuses_while_the_budget_guard_fails_and_the_dry_run_reports_it(self):
        self.over_budget()
        p = self.run_script(self.S, "--apply")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("budget guard refused", p.stderr)
        self.assertEqual(self.mutating(), [], "nothing is created while the guard fails")
        p = self.run_script(self.S)
        self.assertEqual(p.returncode, 0, "the dry run reports, it does not stop")
        self.assertIn("[FAIL] the Cloud SQL budget guard refuses", p.stdout)
        self.assertEqual(self.mutating(), [])

    def test_the_budget_override_is_the_one_audited_override(self):
        self.over_budget()
        p = self.run_script(self.S, "--apply", CSQ_OVERRIDE="true", CSQ_OVERRIDE_REASON="too short")
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(self.mutating(), [])
        p = self.run_script(self.S, "--apply", CSQ_OVERRIDE="true", CSQ_OVERRIDE_REASON="P1 sizing: gateway still at five")
        self.assertEqual(p.returncode, 0, p.stderr)
        w = [l for l in self.mutating() if l.startswith("M gcloud logging write cortex-deploy-override")]
        self.assertEqual(len(w), 2, "one audit entry per gate decision (this script's guard, then the delegated migrate-job guard), both in the shared deploy-override log")
        self.assertTrue(all('"override": "CSQ_OVERRIDE"' in l for l in w))

    def test_an_unregistered_client_aborts_before_any_probe_or_change(self):
        lines = [l for l in open(REAL_REGISTRY).read().splitlines() if not re.match(r"client\s+\S+\s+(%s|%s)\s" % (conf("SPICEDB_SERVICE"), conf("SPICEDB_MIGRATE_JOB")), l)]
        open(self.registry, "w").write("\n".join(lines) + "\n")
        for mode in ("--dry-run", "--apply"):
            p = self.run_script(self.S, mode)
            self.assertNotEqual(p.returncode, 0, mode)
            self.assertIn("is not a row of scripts/config/cloud-sql-clients.conf", p.stderr)
            self.assertEqual(self.mutating(), [])

    def test_a_tag_instead_of_a_digest_is_refused(self):
        bad = os.path.join(self.dir, "bad.conf")
        open(bad, "w").write(CONF.replace(conf("SPICEDB_DIGEST"), "latest"))
        p = self.run_script(self.S, "--apply", SPICEDB_CONF=bad)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("not a digest reference", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_the_migrate_job_goes_through_the_one_implementation_and_waits_for_the_lockdown(self):
        p = self.run_script(self.S, "--apply")
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        self.assertTrue(any(c.startswith(f"run jobs create {conf('SPICEDB_MIGRATE_JOB')}") and "--args migrate,head" in c and conf("SPICEDB_DIGEST") in c for c in m), m)
        self.assertTrue(any(c.startswith(f"run jobs execute {conf('SPICEDB_MIGRATE_JOB')}") for c in m))
        self.assertFalse(any("run deploy" in c for c in m), "the service is not deployed by provisioning")
        self.setUp()
        p = self.run_script(self.S, "--apply", SPICEDB_DB_LOCKDOWN_DONE="UNSET")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("deferred: the manual lockdown step", p.stdout)
        self.assertFalse(any("run jobs" in l for l in self.mutating()), "no job before the lockdown is confirmed")

    def test_the_alert_policy_is_data_and_a_missing_one_aborts(self):
        alerts = json.load(open(os.path.join(ROOT, "scripts", "alerts.json")))["policies"]
        by = {a["name"]: a for a in alerts}
        for name in conf("SPICEDB_ALERT_POLICIES").split("#")[0].strip().split("|"):
            self.assertIn(name, by)
            self.assertIn(f'service_name=\\"{conf("SPICEDB_SERVICE")}\\"', json.dumps(by[name]["condition"]), "the policy names the service from the config")
        empty = os.path.join(self.dir, "alerts.json")
        json.dump({"policies": []}, open(empty, "w"))
        p = self.run_script(self.S, "--apply", ALERTS_CONFIG=empty)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("alert policy missing from scripts/alerts.json", p.stderr)

    # ---- the three P1 exit checks (read-only) ------------------------------------------------------------------------------------------------
    def exit_checks(self, **env):
        return self.run_script(self.S, "--exit-checks", existing=self.all_existing("service"), **env)

    def test_exit_checks_pass_and_change_nothing_and_show_no_credential(self):
        p = self.exit_checks()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.mutating(), [], "read-only")
        for frag in ("[PASS] listed caller cortex-spicedb-probe", "[PASS] unlisted identity cortex-spicedb-probe-denied is refused by Cloud Run IAM (Google front end: 403 Forbidden)",
                     "[PASS] a wrong preshared key is refused by SpiceDB: grpc-status 7 (invalid preshared key)", "P1 exit checks passed"):
            self.assertIn(frag, p.stdout)
        hay = p.stdout + p.stderr + "\n".join(self.log())
        for secret in ("PSKFROMSECRET", "idtoken-for-cortex-spicedb-probe", "idtoken-for-cortex-spicedb-probe-denied"):
            self.assertNotIn(secret, hay, f"{secret} must stay on descriptors")
        sent = self.captured()
        self.assertIn("Authorization: Bearer PSKFROMSECRET", sent)
        self.assertIn("X-Serverless-Authorization: Bearer idtoken-for-cortex-spicedb-probe", sent)

    def test_each_exit_check_fails_loudly(self):
        for env, frag in (({"STUB_UNLISTED_HTTP": "200"}, "[FAIL] unlisted identity"), ({"STUB_WRONG_PSK_GRPC": "0"}, "[FAIL] wrong preshared key"),
                          ({"STUB_GRPC_STATUS": "16"}, "[FAIL] listed caller"),
                          # reached SpiceDB (its own refusal) is NOT the Cloud Run IAM gate
                          ({"STUB_UNLISTED_HTTP": "200\r\ngrpc-status: 7\r\ngrpc-message: invalid preshared key: x"}, "[FAIL] unlisted identity"),
                          # the front end's 403 page is NOT SpiceDB refusing the key
                          ({"STUB_WRONG_PSK_MSG": "%0A<title>403 Forbidden</title>"}, "[FAIL] wrong preshared key"),
                          ({"STUB_WRONG_PSK_MSG": "something else"}, "[FAIL] wrong preshared key")):
            self.setUp()
            p = self.exit_checks(**env)
            self.assertNotEqual(p.returncode, 0, env)
            self.assertIn(frag, p.stdout)
            self.assertIn("P1 exit checks FAILED", p.stderr)

    def test_exit_checks_need_the_service_and_impersonation_and_never_grant_it(self):
        p = self.run_script(self.S, "--exit-checks", existing=self.all_existing())
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("does not exist: run scripts/build-deploy-spicedb.sh first", p.stderr)
        self.setUp()
        p = self.exit_checks(STUB_TOKEN_FAIL="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("serviceAccountTokenCreator", p.stderr)
        self.assertEqual(self.mutating(), [], "the script does not grant the impersonation role")

    # ---- review 2026-12-18 -----------------------------------------------------------------------------------------------------------------
    def test_the_probe_accounts_are_created_least_privilege_and_the_probe_is_a_listed_caller(self):
        p = self.run_script(self.S, "--apply")
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        for sa in (conf("SPICEDB_PROBE_SA_ID"), conf("SPICEDB_PROBE_DENIED_SA_ID")):
            self.assertTrue(any(c.startswith(f"iam service-accounts create {sa} ") for c in m), sa)
        self.assertTrue(any("add-iam-policy-binding spicedb-preshared-key" in c and f"serviceAccount:{conf('SPICEDB_PROBE_SA_ID')}@" in c for c in m), "probe reads the key")
        for c in m:   # neither probe gets a project role, and the denied probe gets nothing at all
            if "projects add-iam-policy-binding" in c:
                self.assertNotIn("probe", c)
            self.assertFalse("add-iam-policy-binding" in c and f"serviceAccount:{conf('SPICEDB_PROBE_DENIED_SA_ID')}@" in c)
        self.setUp()
        p = self.run_script(self.S, "--apply", existing=self.all_existing("service"))
        inv = [l for l in self.mutating() if "run services add-iam-policy-binding" in l and conf("SPICEDB_PROBE_SA_ID") in l]
        self.assertEqual(len(inv), 1, "run.invoker for the probe, on the service")

    def test_the_cloud_sql_role_is_conditioned_to_the_instance_in_check_grant_and_teardown(self):
        p = self.run_script(self.S, "--apply")
        grant = next(l for l in self.mutating() if "projects add-iam-policy-binding" in l)
        cond = f'expression=resource.type == "sqladmin.googleapis.com/Instance" && resource.name == "projects/{PROJECT}/instances/{REGISTRY_INSTANCE}",title={conf("SPICEDB_SA_ROLE_CONDITION_TITLE")}'
        self.assertIn(f"--condition {cond}", grant)
        self.assertNotIn("--condition None", grant)
        td = self.run_script(self.S).stdout.split("=== TEARDOWN")[1]
        self.assertIn("title=" + conf("SPICEDB_SA_ROLE_CONDITION_TITLE"), td)
        self.assertNotIn("--condition None", td)
        self.setUp()   # an existing conditioned binding is skipped; an unconditional one is a loud finding, never "already granted"
        p = self.run_script(self.S, "--apply", existing=self.all_existing("service", "invokeriam"))
        self.assertIn("already has roles/cloudsql.client", p.stdout)
        self.assertFalse(any("projects add-iam-policy-binding" in l for l in self.mutating()))
        self.setUp()
        p = self.run_script(self.S, "--apply", existing=self.all_existing(), STUB_ROLE_UNCONDITIONAL="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("WITHOUT the instance condition", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_a_failed_key_generator_never_creates_a_secret(self):
        bad = os.path.join(self.dir, "bin", "openssl")
        open(bad, "w").write("#!/bin/bash\necho short\n")
        os.chmod(bad, 0o755)
        p = self.run_script(self.S, "--apply")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("preshared key generation failed", p.stderr)
        self.assertFalse(any("secrets create" in l for l in self.mutating()))
        open(bad, "w").write("#!/bin/bash\nexit 1\n")
        self.setUp()
        open(os.path.join(self.dir, "bin", "openssl"), "w").write("#!/bin/bash\nexit 1\n")
        os.chmod(os.path.join(self.dir, "bin", "openssl"), 0o755)
        p = self.run_script(self.S, "--apply")
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(any("secrets create" in l for l in self.mutating()))

    def test_the_automated_lockdown_proof_runs_before_the_migrate_job_and_blocks_it(self):
        p = self.run_script(self.S, "--apply")
        self.assertEqual(p.returncode, 0, p.stderr)
        log = self.log()
        node = next(i for i, l in enumerate(log) if l.startswith("R node") and "check_lockdown.js" in l)
        job = next(i for i, l in enumerate(log) if l.startswith("M gcloud run jobs create"))
        self.assertLess(node, job)
        self.assertIn("lockdown proven", p.stdout)
        self.assertNotIn("PWFROMSECRET", "\n".join(log) + p.stdout, "the password is not in an argument (it travels in the environment)")
        self.setUp()
        p = self.run_script(self.S, "--apply", STUB_LOCKDOWN_FAIL="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("lockdown check did not pass", p.stderr)
        self.assertFalse(any("run jobs" in l for l in self.mutating()), "no migration after a failed proof")
        self.setUp()
        p = self.run_script("scripts/build-deploy-spicedb.sh", "--migrate-job", existing="service,image,job", STUB_LOCKDOWN_FAIL="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(any("run jobs" in l for l in self.mutating()))

    def test_the_lockdown_check_logic_in_check_lockdown_js(self):
        js = r"""
const { checkLockdown } = require(process.argv[1]);
const mk = (rows) => async (sql) => ({ rows: rows(sql) });
const run = async (spec) => checkLockdown({ ownDb: 'spicedb', log: () => {}, connect: async (db) => {
  if (db === 'spicedb') return { end: async () => {}, query: async (sql) => ({ rows: /rolsuper/.test(sql) ? [spec.self] : /pg_database/.test(sql) ? spec.dbs.map((d) => ({ datname: d })) : [] }) };
  if (spec.refuse && spec.refuse.includes(db)) { const e = new Error('no'); e.code = '42501'; throw e; }
  return { end: async () => {}, query: async (sql) => ({ rows: [{ n: /pg_tables/.test(sql) ? (spec.tables[db] || 0) : (spec.creates[db] || 0) }] }) };
} });
(async () => {
  const clean = { rolsuper: false, rolcreaterole: false, rolcreatedb: false, cloudsqlsuperuser: false };
  const out = {};
  out.clean = await run({ self: clean, dbs: ['cortexdrive_app', 'permify', 'postgres'], refuse: ['permify'], tables: {}, creates: {} });
  out.readable = await run({ self: clean, dbs: ['cortexdrive_app'], tables: { cortexdrive_app: 4 }, creates: {} });
  out.creatable = await run({ self: clean, dbs: ['permify'], tables: {}, creates: { permify: 1 } });
  out.superuser = await run({ self: { ...clean, cloudsqlsuperuser: true }, dbs: ['x'], tables: {}, creates: {} });
  out.nodbs = await run({ self: clean, dbs: [], tables: {}, creates: {} });
  // any connection error that is NOT SQLSTATE 42501 is "could not verify", never a pass
  for (const code of ['ECONNREFUSED', '53300', 'ETIMEDOUT', undefined]) {
    try { await checkLockdown({ ownDb: 'spicedb', log: () => {}, connect: async (db) => {
      if (db === 'spicedb') return { end: async () => {}, query: async (sql) => ({ rows: /rolsuper/.test(sql) ? [clean] : [{ datname: 'permify' }] }) };
      const e = new Error('boom'); if (code) e.code = code; throw e; } }); out['err_' + code] = 'PASSED'; }
    catch (e) { out['err_' + code] = e.constructor.name; }
  }
  // 28000 passes ONLY for a listed platform database; the same code on any other database is "could not verify"
  const plat = (dbs, platformDbs) => checkLockdown({ ownDb: 'spicedb', log: () => {}, platformDbs, connect: async (db) => {
    if (db === 'spicedb') return { end: async () => {}, query: async (sql) => ({ rows: /rolsuper/.test(sql) ? [clean] : dbs.map((d) => ({ datname: d })) }) };
    const e = new Error('pg_hba'); e.code = '28000'; throw e; } });
  out.platform_ok = await plat(['cloudsqladmin'], ['cloudsqladmin']);
  try { await plat(['permify'], ['cloudsqladmin']); out.platform_other = 'PASSED'; } catch (e) { out.platform_other = e.constructor.name; }
  try { await plat(['cloudsqladmin'], []); out.platform_unlisted = 'PASSED'; } catch (e) { out.platform_unlisted = e.constructor.name; }
  console.log(JSON.stringify(out));
})();
"""
        p = subprocess.run(["node", "-e", js, os.path.join(ROOT, "scripts", "spicedb", "check_lockdown.js")], capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout)
        self.assertEqual(out["clean"], [])
        self.assertIn("cortexdrive_app: the role holds privileges on 4 table(s)", out["readable"])
        self.assertIn("permify: the role can create objects in 1 schema(s)", out["creatable"])
        self.assertIn("the role has cloudsqlsuperuser", out["superuser"])
        self.assertTrue(any("cannot be trusted" in f for f in out["nodbs"]), "an empty database list is a finding, never a pass")
        for code in ("ECONNREFUSED", "53300", "ETIMEDOUT", "undefined"):
            self.assertEqual(out["err_" + code], "CouldNotVerify", f"{code} is not a permission denial")
        self.assertEqual(out["platform_ok"], [])
        self.assertEqual(out["platform_other"], "CouldNotVerify", "28000 on a customer database is not proof")
        self.assertEqual(out["platform_unlisted"], "CouldNotVerify", "28000 passes only for a configured platform database")

    def test_exit_checks_fail_if_the_operator_can_still_impersonate_a_production_identity(self):
        p = self.exit_checks(STUB_CAN_IMPERSONATE="cortex-gateway")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("[FAIL] the operator can still impersonate cortex-gateway@", p.stdout)
        self.assertIn("P1 exit checks FAILED", p.stderr)
        self.setUp()
        p = self.exit_checks(STUB_LOCKDOWN_FAIL="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("lockdown check did not pass", p.stderr)

    def test_the_closing_note_lists_exactly_what_was_deferred(self):
        p = self.run_script(self.S, "--apply", SPICEDB_DB_LOCKDOWN_DONE="UNSET")
        tail = p.stdout.split("DEFERRED (not done by this run")[1]
        self.assertIn("invoker bindings on cortex-spicedb", tail)
        self.assertIn("migrate job spicedb-migrate", tail)
        self.setUp()
        p = self.run_script(self.S, "--apply", existing=self.all_existing("service", "invokeriam"))
        self.assertIn("Nothing deferred.", p.stdout)
        self.assertNotIn("DEFERRED (not done", p.stdout)

    def test_the_grpc_failure_alert_is_data_and_covers_http_200_failures(self):
        pol = {a["name"]: a for a in json.load(open(os.path.join(ROOT, "scripts", "alerts.json")))["policies"]}["spicedb grpc failures"]
        filt = pol["condition"]["conditionMatchedLog"]["filter"]
        self.assertIn(f'resource.labels.service_name="{conf("SPICEDB_SERVICE")}"', filt)
        for code in ("Internal", "Unavailable", "DeadlineExceeded"):
            self.assertIn(f'"{code}"', filt)
        for client_code in ("NotFound", "Unauthenticated", "PermissionDenied", "InvalidArgument"):
            self.assertNotIn(client_code, filt, "client-side codes are normal and must not page")
        self.assertIn("grpc.code", filt)
        self.assertEqual(pol["rate_limit"], "3600s")
        self.assertNotIn("response_code_class", filt, "the 5xx policy cannot see these: Cloud Run counts them as HTTP 200")

    def test_lockdown_proof_uses_a_dedicated_free_port_stdin_and_stops_its_proxy(self):
        p = self.run_script(self.S, "--apply")
        self.assertEqual(p.returncode, 0, p.stderr)
        port = conf("SPICEDB_LOCKDOWN_PROXY_PORT").split("#")[0].strip()
        self.assertNotEqual(port, "5432")
        self.assertTrue(any(l.startswith("R cloud-sql-proxy") and f"--port {port}" in l for l in self.log()))
        self.assertIn("PWFROMSECRET", open(os.path.join(self.dir, "lockdown-stdin")).read(), "the URI arrives on stdin")
        self.assertEqual(open(os.path.join(self.dir, "lockdown-env-count")).read().strip(), "0", "and is not in the environment")
        self.setUp()
        p = self.run_script(self.S, "--apply", STUB_PORT_BUSY="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("already listens on", p.stderr)
        self.assertFalse(any(l.startswith("R cloud-sql-proxy") for l in self.log()), "an existing listener is refused, never reused")
        self.assertFalse(any("run jobs" in l for l in self.mutating()))
        text = open(os.path.join(ROOT, "scripts/spicedb/lib.sh")).read()
        self.assertIn("trap 'kill", text)
        self.assertNotIn("SPICEDB_URI=", text)

    def test_the_impersonation_post_check_passes_only_on_a_classified_denial(self):
        p = self.exit_checks(STUB_IMPERSONATE_ERRMSG="ERROR: (gcloud.auth.print-identity-token) Unable to reach metadata server: network is unreachable")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("[FAIL] could not verify that the operator cannot impersonate cortex-gateway@", p.stdout)
        self.assertNotIn("[PASS] the operator cannot impersonate", p.stdout)
        sys.path.insert(0, os.path.join(ROOT, "scripts", "lib"))
        import gcloud_notfound as gnf
        self.assertTrue(gnf.is_permission_denied("ERROR: (gcloud.x) PERMISSION_DENIED: iam.serviceAccounts.getOpenIdToken denied", 1))
        self.assertFalse(gnf.is_permission_denied("ERROR: (gcloud.x) PERMISSION_DENIED: nope", 1))
        self.assertFalse(gnf.is_permission_denied("ERROR: (gcloud.x) PERMISSION_DENIED: IAM Service Account Credentials API has not been used in project or it is disabled", 1))
        self.assertFalse(gnf.is_permission_denied("ERROR: (gcloud.x) timeout", 1))
        self.assertFalse(gnf.is_permission_denied("PERMISSION_DENIED", 2), "only exit code 1")


class DeployTest(Base):
    S = "scripts/build-deploy-spicedb.sh"
    LIVE = "service,image,job"

    def test_check_changes_nothing_and_prints_guards_and_the_formula(self):
        p = self.run_script(self.S, "--check", existing=self.LIVE, SPICEDB_DB_LOCKDOWN_DONE="UNSET")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.mutating(), [])
        for frag in ("Image pinned by digest", "Cloud SQL budget: deploying cortex-spicedb (budget 20", "completeness: every Cloud Run service/job naming",
                     "rollout cortex-spicedb: others 12 + old 1 x 3 + new 1 x 3 = 18 (budget 20)", "OK: Cloud SQL budget: every checked scenario <= 20.",
                     "No credentials in plain env vars", "--check: all guards passed"):
            self.assertIn(frag, p.stdout)

    def test_migrate_runs_before_the_first_deploy_and_the_image_is_copied_first(self):
        p = self.run_script(self.S, existing="")
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 1)[1] for l in self.mutating()]
        idx = [next(i for i, c in enumerate(m) if frag in c) for frag in ("docker buildx imagetools create", "run jobs create spicedb-migrate", "run jobs execute spicedb-migrate", "run deploy cortex-spicedb")]
        self.assertEqual(idx, sorted(idx), m)
        self.assertEqual(len(set(idx)), 4)
        self.assertIn("--args migrate,head", m[idx[1]])
        self.assertNotIn("Next: bash scripts/build-deploy-spicedb.sh --migrate-job", p.stdout)
        # the verified ref is exactly the ref the job and the service receive
        ref = f"{REGION}-docker.pkg.dev/{PROJECT}/cortex-images/cortex-spicedb@{conf('SPICEDB_DIGEST')}"
        self.assertTrue(any(l.startswith("R gcloud artifacts docker images describe " + ref) for l in self.log()))
        self.assertIn(f"--image {ref}", m[idx[1]])
        self.assertIn(f"--image {ref}", m[idx[3]])

    def test_deploy_flags_digest_secrets_and_pool_settings(self):
        p = self.run_script(self.S, existing=self.LIVE)
        self.assertEqual(p.returncode, 0, p.stderr)
        deploy = next(l for l in self.mutating() if " run deploy " in l)
        for frag in ("--no-allow-unauthenticated", "--use-http2", "--ingress all", "--cpu 1", "--memory 512Mi", "--min-instances 0", "--max-instances 1",
                     f"--add-cloudsql-instances {PROJECT}:{REGION}:cortex-openfga-db",
                     "--args serve,--telemetry-endpoint=,--datastore-conn-pool-read-max-open=2,--datastore-conn-pool-write-max-open=1,--datastore-conn-pool-read-min-open=0,--datastore-conn-pool-write-min-open=0",
                     "--startup-probe grpc.port=50051", "SPICEDB_DATASTORE_CONN_URI=spicedb-datastore-uri:latest", "SPICEDB_GRPC_PRESHARED_KEY=spicedb-preshared-key:latest"):
            self.assertIn(frag, deploy)
        self.assertRegex(re.search(r"--image (\S+)", deploy).group(1), r"/cortex-spicedb@sha256:[0-9a-f]{64}$")
        self.assertNotIn(":latest", re.sub(r"=\S+:latest", "", deploy))
        self.assertFalse(any(l.startswith("M docker") for l in self.log()), "the image was present: no copy")

    def test_a_wrong_digest_after_the_copy_never_deploys(self):
        p = self.run_script(self.S, existing="service", STUB_DIGEST="sha256:" + "0" * 64)
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(any(" run deploy " in l or "run jobs" in l for l in self.mutating()), "no job and no deploy from an unverified image")

    def test_lockdown_must_be_confirmed_before_anything_migrates(self):
        for args in ((), ("--migrate-job",)):
            self.setUp()
            p = self.run_script(self.S, *args, existing=self.LIVE, SPICEDB_DB_LOCKDOWN_DONE="UNSET")
            self.assertNotEqual(p.returncode, 0)
            self.assertIn("lockdown.sql", p.stderr)
            self.assertEqual(self.mutating(), [])

    def test_the_image_override_variable_is_ignored(self):
        p = self.run_script(self.S, "--check", existing=self.LIVE, SPICEDB_IMAGE="x/y:latest")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("cortex-spicedb@sha256:" + conf("SPICEDB_DIGEST")[7:], p.stdout)
        self.assertNotIn("x/y", p.stdout)

    def test_the_real_registry_passes_the_spicedb_deploy_with_its_migration(self):
        p = self.run_script(self.S, existing=self.LIVE)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("migrate spicedb-migrate: others 12 + live 1 x 3 + job 1 x 2 = 17 (budget 20)", p.stdout)
        self.assertIn("rollout cortex-spicedb: others 12 + old 1 x 3 + new 1 x 3 = 18 (budget 20)", p.stdout)

    def test_an_over_budget_copy_of_the_registry_is_refused_before_anything_changes(self):
        open(self.registry, "w").write(open(REAL_REGISTRY).read().replace("cortex-gateway     2 2", "cortex-gateway     4 2"))
        p = self.run_script(self.S, "--check", existing=self.LIVE)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("rollout cortex-spicedb", p.stdout + p.stderr)
        self.assertIn("over the Cloud SQL budget", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_the_gateway_deploy_uses_max_instances_from_the_registry(self):
        t = open(os.path.join(ROOT, "scripts/build-deploy-gateway.sh")).read()
        self.assertIn('--max-instances "$GATEWAY_MAX_INSTANCES"', t)
        out = subprocess.run(["bash", "-c", 'die(){ echo "$*" >&2; exit 1; }; source scripts/lib/cloud_sql_budget.sh; cloud_sql_client_max cortex-gateway'],
                             capture_output=True, text=True, env={**os.environ, "PYTHON": sys.executable, "REPO": ROOT, "CLOUD_SQL_CLIENTS_CONF": REAL_REGISTRY}, cwd=ROOT, stdin=subprocess.DEVNULL, timeout=60)
        self.assertEqual(out.stdout.strip(), "2", out.stderr)

    def test_an_unreadable_live_k_aborts_before_anything_changes(self):
        self.live.target()
        self.live.revision("gw-1", 2, containers=[{"image": "x", "env": [{"name": "DB_POOL_MAX", "valueFrom": {"secretKeyRef": {"name": "s", "key": "k"}}}]}])
        p = self.run_script(self.S, existing=self.LIVE)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("unreadable", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_max_instances_comes_from_the_registry_assigned_before_the_deploy(self):
        t = open(os.path.join(ROOT, self.S)).read()
        self.assertIn('SPICEDB_MAX_INSTANCES="$(cloud_sql_client_max', t)
        self.assertLess(t.index("SPICEDB_MAX_INSTANCES="), t.index("run_migrate_job()"))
        self.assertNotIn('--max-instances "$(', t)
        self.assertIn('CSQ_DEPLOYING="$SPICEDB_SERVICE"', t)
        self.assertIn('CSQ_MIGRATE="$SPICEDB_MIGRATE_JOB"', t)

    def probe(self, msg, cmd="gc_try gcloud thing describe x", path=None):
        e = {**os.environ, "PATH": path or (self.bin + os.pathsep + os.environ["PATH"]), "STUB_DIR": self.dir, "STUB_FORBIDDEN": "run services describe", "PYTHON": sys.executable, "REPO": ROOT, "STUB_ERRMSG": msg}
        return subprocess.run(["/bin/bash", "-c", 'die(){ echo "$*" >&2; exit 1; }; source scripts/lib/gcloud_probe.sh; ' + cmd + '; echo "rc=$?"'],
                              capture_output=True, text=True, env=e, cwd=ROOT, stdin=subprocess.DEVNULL, timeout=60)

    def test_probe_only_a_proven_not_found_of_that_resource_means_absent(self):
        cmd = "gc_try gcloud run services describe cortex-spicedb"
        for msg in ("ERROR: (gcloud.run.services.describe) Cannot find service [cortex-spicedb]",):
            q = self.probe(msg, cmd=cmd)
            self.assertIn("rc=1", q.stdout, msg)
            self.assertEqual(q.returncode, 0, msg)
        for msg in ("ERROR: (gcloud.run.services.describe) Cannot find service [some-other-service]", "ERROR: NOT_FOUND: Unknown service account",
                    "ERROR: HTTPError 404: x", "ERROR: [cortex-spicedb] could not be found", "ERROR: something was not found",
                    "ERROR: (gcloud.run.services.describe) NOT_FOUND: Project [stub-project] not found", "ERROR: (gcloud) Project not found",
                    "bash: gcloud: command not found", "ERROR: (gcloud.run.services.describe) PERMISSION_DENIED: Permission denied on resource project does-not-exist-zz.",
                    "ERROR: (gcloud.run.jobs.describe) Cannot find job [cortex-spicedb]."):
            q = self.probe(msg, cmd=cmd)
            self.assertNotEqual(q.returncode, 0, msg)
            self.assertNotIn("rc=", q.stdout, msg)
            self.assertIn("other than a proven NOT_FOUND", q.stderr, msg)

    def test_probe_aborts_when_gcloud_is_not_installed(self):
        q = self.probe("x", path=self.dir + "/nothing")
        self.assertNotEqual(q.returncode, 0)
        self.assertIn("is not installed or not on PATH", q.stderr)

    def test_a_missing_project_aborts_provision_and_deploy(self):
        for script, args, frag in (("scripts/spicedb/provision.sh", ("--dry-run",), "secrets describe"), (self.S, ("--check",), "run services describe cortex-spicedb")):
            self.setUp()
            p = self.run_script(script, *args, existing=self.LIVE, STUB_FORBIDDEN=frag, STUB_ERRMSG="ERROR: NOT_FOUND: Project [stub-project] not found")
            self.assertNotEqual(p.returncode, 0, script)
            self.assertEqual(self.mutating(), [])

    def test_lockdown_sql_removes_the_extra_role_attributes_and_documents_the_checks(self):
        t = open(os.path.join(ROOT, "scripts/spicedb/lockdown.sql")).read()
        for frag in ("ALTER ROLE spicedb NOCREATEROLE NOCREATEDB;", "REVOKE cloudsqlsuperuser FROM spicedb;", "rolcreaterole", "pg_has_role('spicedb','cloudsqlsuperuser','member')"):
            self.assertIn(frag, t)

    def test_the_gate_names_itself_as_a_manual_control(self):
        p = self.run_script(self.S, existing=self.LIVE, SPICEDB_DB_LOCKDOWN_DONE="UNSET")
        self.assertIn("MANUAL CONTROL", p.stderr)

    def test_migrate_job_alone_creates_then_executes_and_updates_when_it_exists(self):
        p = self.run_script(self.S, "--migrate-job", existing=self.LIVE.replace(",job", ""))
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        self.assertIn("run jobs create spicedb-migrate", m[0])
        self.assertIn("--max-retries 0", m[0])
        self.assertIn("run jobs execute spicedb-migrate", m[1])
        self.assertFalse(any(" run deploy " in c for c in m))
        self.setUp()
        self.run_script(self.S, "--migrate-job", existing=self.LIVE)
        self.assertIn("run jobs update spicedb-migrate", self.mutating()[0])

    def test_candidate_tag_of_an_existing_service_deploys_without_traffic_and_does_not_migrate(self):
        p = self.run_script(self.S, existing=self.LIVE, CANDIDATE_TAG="cand1")
        self.assertEqual(p.returncode, 0, p.stderr)
        deploy = next(l for l in self.mutating() if " run deploy " in l)
        self.assertIn("--no-traffic --tag cand1", deploy)
        self.assertFalse(any("run jobs" in l for l in self.mutating()), "the shared datastore is not migrated by a candidate")
        self.assertIn("bash scripts/build-deploy-spicedb.sh --migrate-job", p.stdout)

    def test_a_candidate_of_a_service_that_does_not_exist_is_refused_before_the_copy_and_the_migration(self):
        p = self.run_script(self.S, existing="image", CANDIDATE_TAG="cand1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("does not exist yet", p.stderr)
        self.assertEqual(self.mutating(), [], "nothing was copied, migrated or deployed")

    def test_env_drift_that_would_drop_live_settings_aborts(self):
        live = '{"spec":{"template":{"spec":{"containers":[{"env":[{"name":"SOMETHING_ELSE","value":"1"}]}]}}}}'
        p = self.run_script(self.S, existing=self.LIVE, STUB_LIVE_JSON=live)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("would drop live settings", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_a_probe_error_other_than_not_found_aborts_the_drift_check_and_the_image_probe(self):
        for frag in ("run services describe cortex-spicedb", "artifacts docker images describe"):
            self.setUp()
            p = self.run_script(self.S, "--check", existing=self.LIVE, STUB_FORBIDDEN=frag)
            self.assertNotEqual(p.returncode, 0, frag)
            self.assertIn("PERMISSION_DENIED", p.stderr)
            self.assertEqual(self.mutating(), [])

    def test_the_pin_matches_the_local_live_test_pin(self):
        self.assertIn(conf("SPICEDB_DIGEST"), open(os.path.join(ROOT, "scripts/spicedb/run_local_live_tests.sh")).read())


class RegistryTest(unittest.TestCase):
    """One source per number: the registry must match the code it describes."""

    def read(self, rel):
        return open(os.path.join(ROOT, rel), encoding="utf-8").read()

    def client(self, name):
        c = csb.load_registry(REAL_REGISTRY).get(name)
        return c.max, c.k

    def test_connections_per_instance_match_their_sources(self):
        self.assertEqual(self.client("cortex-gateway")[1], int(re.search(r"DB_POOL_MAX \|\| '(\d+)'", self.read("cortex-gateway/utils/db.js")).group(1)))
        # the maintenance job: DB_POOL_MAX=1 set explicitly + the fixed overhead of 2 (lock connection and one poller) in its k_source
        self.assertIn("DB_POOL_MAX=1,", self.read("scripts/deploy-maintenance-job.sh"))
        self.assertEqual(self.client("cortex-maintenance")[1], 1 + 2)
        self.assertIn("env:DB_POOL_MAX:2+2", self.read("scripts/config/cloud-sql-clients.conf"))
        # permify: the script reads its connection count from the registry row (no second copy)
        self.assertIn('PERMIFY_DB_MAX_CONNECTIONS="$(cloud_sql_client_k cortex-permify)"', self.read("scripts/build-deploy-permify.sh"))
        self.assertEqual(self.client("cortex-spicedb")[1], int(conf("SPICEDB_POOL_READ_MAX")) + int(conf("SPICEDB_POOL_WRITE_MAX")))

    def test_the_instance_is_one_source(self):
        inst = re.search(r"^instance (\S+)", self.read("scripts/config/cloud-sql-clients.conf"), re.M).group(1)
        self.assertIn(f'CLOUD_SQL_CONN="${{PROJECT_ID}}:${{REGION}}:{inst}"', self.read("scripts/cloud-env.sh"))

    def test_spicedb_is_protected_by_the_image_retention_list(self):
        self.assertIn("cortex-spicedb", self.read("scripts/config/cloud-run-services.conf").split())

    def test_pool_flags_exist_in_the_pinned_image(self):
        if not shutil.which("docker"):
            self.skipTest("docker not available")
        image = f"authzed/spicedb@{conf('SPICEDB_DIGEST')}"
        if subprocess.run(["docker", "image", "inspect", image], capture_output=True).returncode != 0:
            self.skipTest("the pinned image is not present locally")
        helptext = subprocess.run(["docker", "run", "--rm", image, "serve", "--help"], capture_output=True, text=True).stdout
        for flag in ("--datastore-conn-pool-read-max-open", "--datastore-conn-pool-write-max-open", "--datastore-conn-pool-read-min-open",
                     "--datastore-conn-pool-write-min-open", "--telemetry-endpoint"):
            self.assertIn(flag, helptext)
        self.assertLessEqual(int(conf("SPICEDB_POOL_READ_MIN_OPEN")), int(conf("SPICEDB_POOL_READ_MAX")))
        self.assertLessEqual(int(conf("SPICEDB_POOL_WRITE_MIN_OPEN")), int(conf("SPICEDB_POOL_WRITE_MAX")))


if __name__ == "__main__":
    unittest.main()
