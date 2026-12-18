"""Cloud SQL budget check (spec documents/architecture/cloud-sql-budget-check-spec-2026-12-17.md rev 4): registry loader, the static CI check,
the pre-deploy drift guard (every worked case of the spec's table, against a stub gcloud with a live-state builder), the one not-found matcher
(against the REAL captured messages in fixtures_gcloud_notfound.txt), the role limits and the maintenance paths. No cloud call is made."""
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
import gcloud_notfound as gnf  # noqa: E402

REAL = os.path.join(ROOT, "scripts", "config", "cloud-sql-clients.conf")
PROJECT, REGION = "stub-project", "us-central1"
CONN = "%s:%s:cortex-openfga-db" % (PROJECT, REGION)
FIXTURES = os.path.join(ROOT, "tests", "scripts", "fixtures_gcloud_notfound.txt")
SERVICE_FIXTURE = os.path.join(ROOT, "tests", "scripts", "fixture_run_service_describe_gateway.json")


def registry_text(replace=None, drop=()):
    t = open(REAL).read()
    for a, b in (replace or {}).items():
        assert a in t, a
        t = t.replace(a, b)
    return "\n".join(l for l in t.splitlines() if not any(re.match(r"client\s+\S+\s+%s\s" % re.escape(d), l) for d in drop)) + "\n"


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.bin = os.path.join(self.dir, "bin")
        gcloud_stub.install(self.bin)
        self.write_registry(open(REAL).read())
        self.env = {"PATH": self.bin + os.pathsep + os.environ["PATH"], "STUB_DIR": self.dir, "PROJECT_ID": PROJECT, "REGION": REGION}
        self.saved = dict(os.environ)
        os.environ.update(self.env)
        self.addCleanup(self.restore)

    def restore(self):
        os.environ.clear()
        os.environ.update(self.saved)

    def write_registry(self, text):
        self.registry = os.path.join(self.dir, "clients.conf")
        open(self.registry, "w").write(text)
        os.environ["CLOUD_SQL_CLIENTS_CONF"] = self.registry
        self.reg = csb.load_registry(self.registry)
        self.live = gcloud_stub.Live(self.dir, self.reg)

    def guard(self):
        return csb.Guard(self.reg, csb.Gcloud(PROJECT, REGION), PROJECT, REGION)

    def run_guard(self, deploying, **kw):
        g = self.guard()
        try:
            g.check(deploying, **kw)
            return g, None
        except csb.Abort as e:
            return g, e

    def log(self):
        f = os.path.join(self.dir, "log")
        return open(f).read().splitlines() if os.path.exists(f) else []


class RegistryLoaderTest(Base):
    def load(self, text):
        p = os.path.join(self.dir, "t.conf")
        open(p, "w").write(text)
        return csb.load_registry(p)

    def test_the_real_registry_loads_with_the_spec_rows(self):
        r = csb.load_registry(REAL)
        self.assertEqual((r.instance, r.budget), ("cortex-openfga-db", 20))
        self.assertEqual([(c.name, c.kind, c.max, c.k) for c in r.clients],
                         [("cortex-gateway", "service", 2, 2), ("cortex-permify", "service", 1, 4), ("cortex-spicedb", "service", 1, 3),
                          ("cortex-maintenance", "scheduled", 1, 3), ("permify-migrate", "manual", 1, 2), ("spicedb-migrate", "manual", 1, 2),
                          ("operator-session", "manual", 1, 1)])

    def test_bad_registries_abort(self):
        base = registry_text()
        for label, text, frag in (
                ("no budget", base.replace("budget 20", ""), "needs a numeric 'budget'"),
                ("non-numeric budget", base.replace("budget 20", "budget x"), "must be a number"),
                ("no instance", base.replace("instance cortex-openfga-db", ""), "needs an 'instance'"),
                ("duplicate", base + "client service cortex-gateway 1 1 - app env:X:1\n", "duplicate client"),
                ("unknown kind", base + "client daemon d 1 1 - app env:X:1\n", "unknown kind"),
                ("non-numeric max", base + "client service z x 1 - app env:X:1\n", "must be numbers"),
                ("service without k_source", base + "client service z 1 1 - app -\n", "needs a k_source"),
                ("bad k_source", base + "client service z 1 1 - app envx\n", "bad k_source"),
                ("manual with a non-service owner", base + "client manual m 1 1 cortex-maintenance app -\n", "not a service row"),
                ("owner on a service", base + "client service z 1 1 cortex-gateway app env:X:1\n", "only manual rows have an owner"),
                ("short row", base + "client service z 1 1\n", "a client row is")):
            with self.assertRaises(csb.Abort, msg=label) as cm:
                self.load(text)
            self.assertIn(frag, str(cm.exception), label)

    def test_permify_decommission_removes_both_rows_together(self):
        r = self.load(registry_text(drop=("cortex-permify", "permify-migrate")))
        self.assertEqual([c.name for c in r.clients], ["cortex-gateway", "cortex-spicedb", "cortex-maintenance", "spicedb-migrate", "operator-session"])
        with self.assertRaises(csb.Abort) as cm:
            self.load(registry_text(drop=("cortex-permify",)))
        self.assertIn("decommission removes a service and its migrate job together", str(cm.exception))
        self.assertEqual(csb.static_check(r), [])


class StaticCheckTest(Base):
    def test_numbers_of_the_spec(self):
        s = dict(csb.static_scenarios(self.reg))
        t = sorted(s.values())
        self.assertEqual(self.reg.steady(), 14)
        self.assertEqual(self.reg.operator_k(), 1)
        by = {l.split(":")[0]: v for l, v in s.items()}
        self.assertEqual(by["steady + operator"], 15)
        self.assertEqual((by["rollout cortex-gateway"], by["rollout cortex-permify"], by["rollout cortex-spicedb"]), (19, 19, 18))
        self.assertEqual((by["migrate permify-migrate"], by["migrate spicedb-migrate"]), (17, 17))
        self.assertEqual(max(t), 19)
        self.assertEqual(csb.static_check(self.reg), [])

    def test_raising_the_gateway_to_three_fails_ci(self):
        self.write_registry(registry_text({"cortex-gateway     2 2": "cortex-gateway     3 2"}))
        bad = csb.static_check(self.reg)
        self.assertTrue(any("rollout cortex-gateway" in b for b in bad), bad)

    def test_the_static_check_needs_no_gcloud(self):
        p = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "lib", "cloud_sql_budget.py"), "static"], capture_output=True, text=True,
                           env={"PATH": "/nonexistent", "CLOUD_SQL_CLIENTS_CONF": REAL}, stdin=subprocess.DEVNULL)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("OK: steady 14; every scenario <= 20", p.stdout)

    def test_role_limits_follow_the_registry_and_are_what_the_sql_applies(self):
        self.assertEqual(csb.role_limits(self.reg), {"cortex-app-user": 11, "permify": 10, "spicedb": 8})
        sql = open(os.path.join(ROOT, "scripts", "sql", "role-connection-limits.sql")).read()
        for role, n in csb.role_limits(self.reg).items():
            self.assertIn('ALTER ROLE "%s" CONNECTION LIMIT %d;' % (role, n), sql)
        self.assertIn("SELECT rolname, rolconnlimit FROM pg_roles", sql.split("\\if")[0], "the dry run prints the current limits first")
        self.assertIn("\\if :{?apply}", sql)
        self.assertGreater(sum(csb.role_limits(self.reg).values()), self.reg.budget, "ceilings sum above the budget by design")
        self.assertNotIn("CONNECTION LIMIT", open(os.path.join(ROOT, "scripts", "spicedb", "lockdown.sql")).read().replace("--", "#"))


class GuardCases(Base):
    """The worked cases of the spec (section 8). Expected numbers are written out here, not computed by the code under test."""

    def setUp(self):
        super().setUp()
        self.live.target()

    def ok(self, deploying, **kw):
        g, e = self.run_guard(deploying, **kw)
        self.assertIsNone(e, str(e))
        return "\n".join(g.lines)

    def abort(self, deploying, frag, overridable=None, **kw):
        g, e = self.run_guard(deploying, **kw)
        self.assertIsNotNone(e, "expected an abort:\n" + "\n".join(g.lines))
        self.assertIn(frag, str(e) + "\n".join(g.lines))
        if overridable is not None:
            self.assertEqual(e.overridable, overridable, str(e))
        return e

    # 1-3 the target state passes every deploy
    def test_1_target_gateway_deploy(self):
        self.assertIn("rollout cortex-gateway: others 11 + old 2 x 2 + new 2 x 2 = 19 (budget 20)", self.ok("cortex-gateway"))

    def test_2_target_permify_deploy(self):
        self.assertIn("rollout cortex-permify: others 11 + old 1 x 4 + new 1 x 4 = 19 (budget 20)", self.ok("cortex-permify"))

    def test_3_target_spicedb_deploy_with_its_migration(self):
        out = self.ok("cortex-spicedb", migrate="spicedb-migrate")
        self.assertIn("rollout cortex-spicedb: others 12 + old 1 x 3 + new 1 x 3 = 18 (budget 20)", out)
        self.assertIn("migrate spicedb-migrate: others 12 + live 1 x 3 + job 1 x 2 = 17 (budget 20)", out)

    def test_3b_maintenance_deploy(self):
        self.assertIn("after-state with cortex-maintenance: others 12 + 1 x 3 = 15 (budget 20)", self.ok("cortex-maintenance"))

    # 4-5 today's state: stale tags and an oversized permify block other deploys; the printed fix is candidate + promote
    def today(self):
        self.live.service("cortex-gateway", [("cortex-gateway-00263-lor", 100, None, 5), ("cortex-gateway-00252-heg", 0, "exp1216", 5), ("cortex-gateway-00253-dow", 0, "exp1216b", 5)])
        self.live.service("cortex-permify", [("pf-1", 100, None, 2)])
        self.live.remove("services", "cortex-spicedb")

    def test_4_today_gateway_with_two_stale_tags_blocks_spicedb(self):
        self.today()
        e = self.abort("cortex-spicedb", "exceeds the registry", overridable=True)
        t = str(e)
        self.assertIn("live 15 x K 2 exceeds the registry 2 x 2", t)
        self.assertIn("gcloud run services update-traffic cortex-gateway --remove-tags exp1216,exp1216b --region us-central1 --project stub-project", t)
        self.assertIn("bash scripts/promote.sh cortex-gateway <tag>", t)
        self.assertNotIn("services update cortex-gateway --max-instances", t, "an update would only create a 0% revision")
        # after the tags are removed the gateway is at 5 > 2: the fix is a candidate + promote, no remove-tags
        self.live.service("cortex-gateway", [("cortex-gateway-00263-lor", 100, None, 5)])
        e = self.abort("cortex-spicedb", "live 5 x K 2 exceeds the registry 2 x 2")
        self.assertNotIn("--remove-tags", str(e))
        self.assertIn("CANDIDATE_TAG=<tag> bash scripts/build-deploy-gateway.sh", str(e))

    def test_5_today_permify_at_two_blocks_the_gateway_deploy_and_the_violation_is_overridable(self):
        self.today()
        self.live.service("cortex-gateway", [("gw-1", 100, None, 5)])
        e = self.abort("cortex-gateway", "rollout cortex-gateway = ", overridable=True)
        self.assertIn("cortex-permify live 2 x K 4 exceeds the registry 1 x 4", str(e) + "\n".join(self.guard().lines))
        self.assertIn("CSQ_OVERRIDE=true CSQ_OVERRIDE_REASON=", str(e))   # the ONE audited override contract (scripts/lib/audited_override.sh)
        # P1 step 3: with the gateway at the registry size no other client blocks Permify, but ITS OWN rollout still counts the live 2 instances
        # (others 11 + old 2 x 4 + new 1 x 4 = 23 > 20): the override covers this step as well
        self.live.service("cortex-gateway", [("gw-2", 100, None, 2)])
        e = self.abort("cortex-permify", "rollout cortex-permify = 23 > budget 20", overridable=True)
        self.assertNotIn("exceeds the registry", str(e), "no other client is above its registry any more")
        # once Permify is at 1 the whole registry is steady: no override anywhere
        self.live.service("cortex-permify", [("pf-2", 100, None, 1)])
        self.ok("cortex-gateway")
        self.ok("cortex-permify")

    def test_5b_the_python_guard_has_no_override_of_its_own(self):
        """D-87: one override mechanism. CSQ_OVERRIDE in the environment changes nothing here; exit 4 hands the decision to audited_override."""
        src = open(os.path.join(ROOT, "scripts", "lib", "cloud_sql_budget.py")).read()
        self.assertNotIn('os.environ.get("CSQ_OVERRIDE"', src)
        self.assertNotIn("logging write", src)
        self.today()
        os.environ["CSQ_OVERRIDE"] = "true"
        os.environ["CSQ_OVERRIDE_REASON"] = "P1 sizing, Permify still 2"
        self.live.service("cortex-gateway", [("gw-1", 100, None, 5)])
        self.abort("cortex-gateway", "rollout cortex-gateway = ", overridable=True)
        self.assertFalse([l for l in self.log() if "logging write" in l])
        env = dict(os.environ)
        p = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "lib", "cloud_sql_budget.py"), "check", "--deploying", "cortex-gateway"],
                           capture_output=True, text=True, env=env, stdin=subprocess.DEVNULL)
        self.assertEqual(p.returncode, csb.EXIT_OVERRIDABLE, p.stdout + p.stderr)
        self.live.service("cortex-gateway", [("gw-1", 100, None, 2)])
        self.live.raw_job("rogue-job", {"metadata": {"name": "rogue-job"}, "spec": {"template": {"metadata": {"annotations": {"run.googleapis.com/cloudsql-instances": CONN}}}}})
        p = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "lib", "cloud_sql_budget.py"), "check", "--deploying", "cortex-gateway"],
                           capture_output=True, text=True, env=env, stdin=subprocess.DEVNULL)
        self.assertEqual(p.returncode, 1, "a structural abort is never overridable: " + p.stderr)

    def test_5c_the_shell_guard_overrides_only_through_audited_override(self):
        """D-87: check_cloud_sql_budget turns the guard's exit 4 into the ONE audited override (CSQ_OVERRIDE=true + CSQ_OVERRIDE_REASON, log
        cortex-deploy-override, alert 'deploy gate override used'); no reason, a short reason or a failed audit write refuse the deploy."""
        self.today()
        self.live.service("cortex-gateway", [("gw-1", 100, None, 5)])
        lib = os.path.join(ROOT, "scripts", "lib", "cloud_sql_budget.sh")

        def run(**env):
            e = {**os.environ, "REPO": ROOT, "PYTHON": sys.executable, **env}
            for k in ("CSQ_OVERRIDE", "CSQ_OVERRIDE_REASON", "STUB_FAIL"):
                if k not in env:
                    e.pop(k, None)
            if os.path.exists(os.path.join(self.dir, "log")):
                os.remove(os.path.join(self.dir, "log"))
            return subprocess.run(["bash", "-c", 'die() { echo "$*" >&2; exit 1; }; source "%s"; CSQ_DEPLOYING=cortex-gateway; check_cloud_sql_budget; echo PASSED' % lib],
                                  capture_output=True, text=True, env=e, cwd=ROOT, stdin=subprocess.DEVNULL)
        r = run()
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("PASSED", r.stdout)
        self.assertFalse([l for l in self.log() if "logging write" in l], "no override requested: no audit entry")
        r = run(CSQ_OVERRIDE="true", CSQ_OVERRIDE_REASON="too short")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("needs CSQ_OVERRIDE_REASON", r.stdout + r.stderr)
        r = run(CSQ_OVERRIDE="P1 sizing, Permify still 2")   # the old form (the reason in the switch) is not an override any more
        self.assertNotEqual(r.returncode, 0)
        r = run(CSQ_OVERRIDE="true", CSQ_OVERRIDE_REASON="P1 sizing, Permify still 2", STUB_FAIL="logging write")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("audit entry could not be written", r.stdout + r.stderr)
        r = run(CSQ_OVERRIDE="true", CSQ_OVERRIDE_REASON="P1 sizing, Permify still 2")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASSED", r.stdout)
        w = [l for l in self.log() if l.startswith("M gcloud logging write cortex-deploy-override")]
        self.assertEqual(len(w), 1, self.log())
        payload = json.loads(re.search(r"cortex-deploy-override (\{.*\}) --payload-type", w[0]).group(1))
        self.assertEqual((payload["event"], payload["override"], payload["reason"]), ("deploy_override", "CSQ_OVERRIDE", "P1 sizing, Permify still 2"))
        self.assertIn("cortex-gateway", payload["failed_check"])
        # a structural problem (exit 1) is never overridable, whatever the switches say
        self.live.raw_job("rogue-job", {"metadata": {"name": "rogue-job"}, "spec": {"template": {"metadata": {"annotations": {"run.googleapis.com/cloudsql-instances": CONN}}}}})
        r = run(CSQ_OVERRIDE="true", CSQ_OVERRIDE_REASON="P1 sizing, Permify still 2")
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse([l for l in self.log() if "logging write" in l])

    # 6 an unpromoted candidate tag counts, also for the client itself
    def test_6_unpromoted_candidate_counts(self):
        self.live.service("cortex-gateway", [("gw-1", 100, None, 2), ("gw-cand", 0, "cand", 5)])
        self.abort("cortex-spicedb", "live 7 x K 2 exceeds the registry 2 x 2")
        self.abort("cortex-gateway", "rollout cortex-gateway = 29 > budget 20")   # others 11 + (2+5) x 2 + 2 x 2

    # 7 rollback to a revision with a bigger maxScale
    def test_7_rollback_target_with_max_scale_five(self):
        self.live.revision("gw-old", 5, client="cortex-gateway")
        e = self.abort("cortex-gateway", "rollout cortex-gateway = 25 > budget 20", rollback_rev="gw-old")   # 11 + 2x2 + 5x2
        self.assertIn("Deploy a candidate from the registry config and roll back to that.", str(e))
        self.live.revision("gw-fine", 2, client="cortex-gateway")
        self.assertIn("= 19 (budget 20)", self.ok("cortex-gateway", rollback_rev="gw-fine"))

    # 8 completeness
    def test_8_an_unregistered_client_aborts_every_deploy(self):
        self.live.raw_job("rogue-job", {"metadata": {"name": "rogue-job"}, "spec": {"template": {"metadata": {"annotations": {"run.googleapis.com/cloudsql-instances": CONN}}}}})
        self.abort("cortex-gateway", "rogue-job uses %s but is not in the Cloud SQL client registry" % CONN, overridable=False)
        self.abort("cortex-gateway", "rogue-job uses", overridable=False)
        self.live.remove("jobs", "rogue-job")
        self.live.revision("rogue-rev", 1, containers=[{"image": "x"}], annotations={"run.googleapis.com/cloudsql-instances": "other:r:i, " + CONN})
        self.live.raw_service("rogue-svc", {"metadata": {"name": "rogue-svc"}, "status": {"traffic": [{"revisionName": "rogue-rev", "percent": 100}]}})
        self.abort("cortex-gateway", "rogue-svc uses %s" % CONN, overridable=False)

    def test_8b_a_service_naming_another_instance_is_fine_and_a_non_client_runs_completeness_only(self):
        self.live.revision("other-rev", 1, containers=[{"image": "x"}], annotations={"run.googleapis.com/cloudsql-instances": "p:r:another-db"})
        self.live.raw_service("bento", {"metadata": {"name": "bento"}, "status": {"traffic": [{"revisionName": "other-rev", "percent": 100}]}})
        self.ok("cortex-gateway")
        g = self.guard()
        g.check_non_client("cortex-bento")
        self.assertIn("OK: cortex-bento is not a client", "\n".join(g.lines))
        with self.assertRaises(csb.Abort):
            self.guard().check_non_client("cortex-gateway")
        self.live.raw_job("rogue-job", {"metadata": {"name": "rogue-job"}, "spec": {"x": {"run.googleapis.com/cloudsql-instances": CONN}}})
        with self.assertRaises(csb.Abort):
            self.guard().check_non_client("cortex-bento")

    # 9 unlimited
    def test_9_an_unlimited_other_client_aborts_and_is_not_overridable(self):
        for empty in (None, "", "0"):
            self.live.revision("gw-1", None if empty is None else int(empty or 0) and 0, client="cortex-gateway", annotations={} if empty is None else {csb.MAXSCALE_ANNOTATION: empty})
            self.abort("cortex-permify", "unlimited max instances", overridable=False)
        self.abort("cortex-permify", "unlimited max instances", overridable=False)
        # D itself unlimited: the deploy fixes it; counted at its registry max with a warning
        out = self.ok("cortex-gateway")
        self.assertIn("unlimited old revision: counted at its registry max 2", out)
        # --report shows the ceiling instead of aborting
        rep = csb.report(self.reg, csb.Gcloud(PROJECT, REGION), PROJECT, REGION)
        self.assertGreaterEqual(rep, 0)

    # 10 old K differs from new K
    def test_10_each_revision_set_is_counted_with_its_own_k(self):
        self.write_registry(registry_text({"cortex-gateway     2 2": "cortex-gateway     2 3"}))
        self.live.target()
        self.live.service("cortex-gateway", [("gw-1", 100, None, 2)], k=2)   # live K = 2, the new revision will have K = 3
        self.abort("cortex-gateway", "rollout cortex-gateway = 21 > budget 20", overridable=True)   # others 11 + old 2x2 + new 2x3
        self.write_registry(registry_text())
        self.live.target()
        self.live.service("cortex-gateway", [("gw-1", 100, None, 2)], k=3)   # old K 3 > registry 2: another client's K above the registry
        self.abort("cortex-permify", "live 2 x K 3 exceeds the registry 2 x 2")
        self.abort("cortex-gateway", "rollout cortex-gateway = 21 > budget 20")   # 11 + 2x3 + 2x2

    # 11 decommission
    def test_11_permify_decommission_two_rows(self):
        self.write_registry(registry_text(drop=("cortex-permify", "permify-migrate")))
        self.live.service("cortex-gateway", [("gw-1", 100, None, 2)])
        self.live.service("cortex-spicedb", [("sp-1", 100, None, 1)])
        self.live.job("cortex-maintenance")
        self.assertIn("= 15 (budget 20)", self.ok("cortex-gateway"))   # others 3+3+1 = 7 + 4 + 4
        self.assertEqual(self.reg.steady(), 10)

    # 12 migrate vs a tagged candidate
    def test_12_a_migrate_is_refused_while_a_candidate_is_tagged(self):
        self.live.service("cortex-spicedb", [("sp-1", 100, None, 1), ("sp-cand", 0, "cand1", 1)])
        self.abort("spicedb-migrate", "refusing to run spicedb-migrate", overridable=False)
        self.abort("cortex-spicedb", "refusing to run spicedb-migrate", overridable=False, migrate="spicedb-migrate")
        self.abort("spicedb-migrate", "refusing to run", overridable=False)
        # a second candidate (no migrate) counts the first one: others 12 + (1+1) x 3 + 3 = 21
        self.abort("cortex-spicedb", "rollout cortex-spicedb = 21 > budget 20")

    # 13 structural
    def test_13_structural_aborts(self):
        self.abort("", "CSQ_DEPLOYING is empty")
        self.abort("nope", "no client 'nope'")
        self.abort("operator-session", "human session")
        self.live.job("cortex-maintenance", task_count=2)
        self.abort("cortex-gateway", "ONE task at a time", overridable=False)
        self.live.job("cortex-maintenance", k=3)
        self.live.revision("gw-1", 2, containers=[{"image": "x", "env": [{"name": "DB_POOL_MAX", "valueFrom": {"secretKeyRef": {"name": "s", "key": "k"}}}]}])
        self.abort("cortex-permify", "K is unreadable", overridable=False)
        self.live.revision("gw-1", 2, client="cortex-gateway")
        self.live.revision("pf-1", 1, containers=[{"image": "x", "args": ["serve"]}])
        self.abort("cortex-gateway", "K is unreadable")
        self.live.revision("pf-1", 1, client="cortex-permify")
        self.ok("cortex-gateway")
        # an absent job holds 0 (V = 0, like services)
        self.live.remove("jobs", "cortex-maintenance")
        self.assertIn("cortex-maintenance: absent (holds 0)", self.ok("cortex-gateway"))

    def test_13b_a_not_found_for_another_resource_aborts(self):
        os.environ["STUB_FORBIDDEN"] = "run services describe cortex-permify"
        os.environ["STUB_ERRMSG"] = "ERROR: (gcloud.run.services.describe) Cannot find service [some-other-service]"
        self.abort("cortex-gateway", "reason other than a proven NOT_FOUND")
        os.environ["STUB_ERRMSG"] = "ERROR: (gcloud.run.services.describe) PERMISSION_DENIED: Permission denied on resource project does-not-exist-zz."
        self.abort("cortex-gateway", "reason other than a proven NOT_FOUND")
        os.environ["STUB_ERRMSG"] = "ERROR: (gcloud.run.services.describe) Cannot find service [cortex-permify]"
        self.assertIn("cortex-permify: absent (holds 0)", self.ok("cortex-gateway"))   # the REAL not-found of THIS resource = absent

    def test_13c_gcloud_missing_aborts_before_any_read(self):
        os.environ["PATH"] = "/nonexistent"
        with self.assertRaises(csb.Abort) as cm:
            csb.Gcloud(PROJECT, REGION)
        self.assertIn("'gcloud' is not installed", str(cm.exception))

    # --report never blocks and never writes an audit entry
    def test_14_report_never_overrides(self):
        self.today()
        os.environ["CSQ_OVERRIDE"] = "true"
        os.environ["CSQ_OVERRIDE_REASON"] = "must not be used by report"
        p = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "lib", "cloud_sql_budget.py"), "report"], capture_output=True, text=True,
                           env=dict(os.environ), stdin=subprocess.DEVNULL)
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertIn("WOULD ABORT", p.stdout)
        self.assertFalse([l for l in self.log() if "logging write" in l])

    def test_15_cli_exit_codes(self):
        cli = [sys.executable, os.path.join(ROOT, "scripts", "lib", "cloud_sql_budget.py"), "check", "--deploying"]
        run = lambda *a: subprocess.run(cli + list(a), capture_output=True, text=True, env=dict(os.environ), stdin=subprocess.DEVNULL)
        self.assertEqual(run("cortex-gateway").returncode, 0)
        self.assertEqual(run("").returncode, 1)
        self.assertIn("CSQ_DEPLOYING is empty", run("").stderr)


class RealMessagesTest(unittest.TestCase):
    """gcloud_notfound against the REAL output captured in fixtures_gcloud_notfound.txt (placeholders filled)."""

    def blocks(self):
        out, cur = [], None
        for line in open(FIXTURES, encoding="utf-8").read().splitlines():
            if line.startswith("### "):
                cur = {"cmd": line[4:], "err": [], "exit": None}
                out.append(cur)
            elif cur is not None and line.startswith("exit="):
                cur["exit"] = int(line[5:]) if line[5:] else 1
            elif cur is not None:
                cur["err"].append(line)
        for b in out:
            t = "\n".join(b["err"]).replace("<num>", "123456789").replace("<account>", "a@b.c").replace("<project>", "stub-project")
            b["err"] = t
            b["words"] = b["cmd"].replace("<project>", "stub-project").replace("<num>", "1").split()
        return out

    def test_every_captured_message_is_classified(self):
        got = {}
        for b in self.blocks():
            got[" ".join(b["words"][1:5])] = gnf.is_not_found(b["words"], b["err"], b["exit"])
        self.assertTrue(got["secrets describe zz-nonexistent-probe"])
        self.assertTrue(got["run services describe zz-nonexistent-probe"])
        self.assertTrue(got["run jobs describe zz-nonexistent-probe"])
        # a service account / sql database describe is never "absent" (the message names no resource): probed with list instead
        self.assertFalse([v for k, v in got.items() if k.startswith("iam service-accounts describe")][0])
        self.assertFalse([v for k, v in got.items() if k.startswith("sql databases describe")][0])
        # the wrong-project permission error is not absent
        self.assertFalse([v for k, v in got.items() if k.startswith("run services describe cortex-gateway")][0])
        # the lists answer exit 0: nothing to classify; a missing instance is HTTPError 403
        self.assertFalse(gnf.is_not_found(["gcloud", "sql", "databases", "list", "--instance", "x"], "ERROR: (gcloud.sql.databases.list) HTTPError 403: The client is not authorized to make this request.", 1))

    def test_the_same_message_with_another_name_aborts(self):
        for b in self.blocks():
            w = b["words"]
            if w[1:3] in (["secrets", "describe"], ["run", "services"], ["run", "jobs"]) and "zz-nonexistent-probe" in b["err"]:
                other = [x if x != "zz-nonexistent-probe" else "another-name" for x in w]
                self.assertTrue(gnf.is_not_found(w, b["err"], b["exit"]))
                self.assertFalse(gnf.is_not_found(other, b["err"], b["exit"]), " ".join(w))

    def test_image_not_found_counts_only_after_the_repository_was_described(self):
        b = next(b for b in self.blocks() if "artifacts docker images describe" in b["cmd"])
        self.assertFalse(gnf.is_not_found(b["words"], b["err"], b["exit"]))
        self.assertFalse(gnf.is_not_found(b["words"], b["err"], b["exit"], context="other"))
        self.assertTrue(gnf.is_not_found(b["words"], b["err"], b["exit"], context="repo-verified"))

    def test_only_exit_one_and_the_first_error_line_count(self):
        w = ["gcloud", "run", "services", "describe", "svc"]
        msg = "ERROR: (gcloud.run.services.describe) Cannot find service [svc]"
        self.assertTrue(gnf.is_not_found(w, msg, 1))
        self.assertFalse(gnf.is_not_found(w, msg, 2))
        self.assertFalse(gnf.is_not_found(w, "ERROR: (gcloud.run.services.describe) PERMISSION_DENIED: x\n" + msg, 1), "a later line cannot turn a failure into absent")
        self.assertFalse(gnf.is_not_found(w, "WARNING: x\n", 1))
        self.assertTrue(gnf.is_not_found(w, "WARNING: x\n" + msg, 1), "warnings before the first ERROR line are ignored")
        self.assertFalse(gnf.is_not_found(["gcloud", "run", "revisions", "describe", "svc"], msg, 1), "a command without a conf row is never absent")
        self.assertFalse(gnf.is_not_found(["gcloud", "run", "jobs", "describe", "svc"], msg, 1), "the (gcloud.<group>) token must be the command that ran")

    def test_the_service_fixture_pins_traffic_to_a_revision(self):
        d = json.load(open(SERVICE_FIXTURE))
        self.assertEqual([(e.get("revisionName"), e.get("percent"), e.get("tag")) for e in d["spec"]["traffic"]],
                         [("cortex-gateway-00263-lor", 100, None), ("cortex-gateway-00252-heg", None, "exp1216"), ("cortex-gateway-00253-dow", None, "exp1216b")])
        self.assertFalse(any(e.get("latestRevision") for e in d["spec"]["traffic"]))

    def test_the_guard_reads_the_real_service_fixture(self):
        d = json.load(open(SERVICE_FIXTURE))
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        gcloud_stub.install(os.path.join(tmp, "bin"))
        reg = csb.load_registry(REAL)
        live = gcloud_stub.Live(tmp, reg)
        live.raw_service("cortex-gateway", d)
        for rev in ("cortex-gateway-00263-lor", "cortex-gateway-00252-heg", "cortex-gateway-00253-dow"):
            live.revision(rev, 5, client="cortex-gateway")
        old = dict(os.environ)
        os.environ.update({"PATH": os.path.join(tmp, "bin") + os.pathsep + old["PATH"], "STUB_DIR": tmp})
        try:
            sl = csb.read_service(csb.Gcloud(PROJECT, REGION), reg.get("cortex-gateway"))
        finally:
            os.environ.clear()
            os.environ.update(old)
        self.assertEqual((sl.total, sl.k, sorted(sl.tags)), (15, 2, ["exp1216", "exp1216b"]))


class WiringTest(unittest.TestCase):
    """Every deploy path runs the guard (spec s.3), through the registry and the one matcher."""

    def read(self, rel):
        return open(os.path.join(ROOT, rel), encoding="utf-8").read()

    def test_every_build_deploy_script_runs_the_guard(self):
        clients = {"gateway": "CSQ_DEPLOYING=cortex-gateway", "permify": "CSQ_DEPLOYING=cortex-permify", "spicedb": 'CSQ_DEPLOYING="$SPICEDB_SERVICE"'}
        for name, frag in clients.items():
            t = self.read("scripts/build-deploy-%s.sh" % name)
            self.assertIn(frag, t, name)
            self.assertIn("check_cloud_sql_budget", t, name)
        for name, svc in (("bento", "cortex-bento"), ("mcp", "cortex-mcp"), ("ui", "cortex-ui"), ("worker", "cortex-ingest-worker"), ("finops-push", "cortex-finops-push")):
            self.assertIn("check_cloud_sql_budget_nonclient %s" % svc, self.read("scripts/build-deploy-%s.sh" % name), name)
        self.assertIn("CSQ_DEPLOYING=cortex-maintenance", self.read("scripts/deploy-maintenance-job.sh"))
        self.assertIn('CSQ_DEPLOYING="$MIGRATE_JOB"', self.read("scripts/build-deploy-permify.sh"))
        pr = self.read("scripts/promote.sh")
        self.assertIn('CSQ_DEPLOYING="$SVC" CSQ_ROLLBACK_REV="$ROLLBACK_REV" check_cloud_sql_budget', pr)

    def test_the_guard_runs_before_the_build_in_the_gateway_script(self):
        t = self.read("scripts/build-deploy-gateway.sh")
        self.assertLess(t.index("check_cloud_sql_budget"), t.index("build_image_digest"))

    def test_there_is_one_not_found_decision(self):
        for rel in ("scripts/lib/gcloud_probe.sh", "scripts/lib/cloud-run-jobs.sh"):
            t = self.read(rel)
            self.assertNotIn("grep -E 'NOT_FOUND", t, rel)
            self.assertNotIn("Cannot find", re.sub(r"(?m)^\s*#.*$", "", t), rel + " must not carry its own matcher")
        self.assertIn("gcloud_notfound.py", self.read("scripts/lib/gcloud_probe.sh"))

    def test_candidate_of_an_absent_service_is_refused_by_every_deploy_script(self):
        self.assertIn("refuse_candidate_on_create", self.read("scripts/deploy-candidate.sh"))
        for name in ("gateway", "mcp", "bento", "ui", "permify", "spicedb"):
            self.assertRegex(self.read("scripts/build-deploy-%s.sh" % name), r"(?m)^CANDIDATE_SERVICE=\S+$", name)

    def test_permify_drift_guard_fails_closed_and_uses_the_repo_python(self):
        t = self.read("scripts/build-deploy-permify.sh")
        self.assertNotIn("python3", t)
        self.assertNotIn("|| echo '{}'", t)
        self.assertIn("gc_try gcloud run services describe", t)


class PromoteRollbackGuardTest(Base):
    """promote.sh --rollback runs the guard BEFORE any traffic moves (stub gcloud; nothing real)."""

    def rev_doc(self, name, svc="cortex-gateway"):
        return {"metadata": {"name": name, "labels": {"serving.knative.dev/service": svc}, "annotations": {csb.MAXSCALE_ANNOTATION: "5"}},
                "spec": {"containers": [gcloud_stub.k_container("env:DB_POOL_MAX:2", 2)]},
                "status": {"conditions": [{"type": "Ready", "status": "True"}], "imageDigest": "x@sha256:" + "a" * 64}}

    def run_promote(self, rev, *extra, **env_extra):
        self.live.target()
        self.live.service("cortex-gateway", [("gw-1", 100, None, 2)])
        d = self.rev_doc(rev)
        os.makedirs(os.path.join(self.dir, "live", "revisions"), exist_ok=True)
        json.dump(d, open(os.path.join(self.dir, "live", "revisions", rev + ".json"), "w"))
        env = dict(os.environ, PYTHON=sys.executable, REPO=ROOT, REGISTRY="reg/cortex-images", STUB_EXISTING="image", **env_extra)
        return subprocess.run(["bash", os.path.join(ROOT, "scripts", "promote.sh"), "cortex-gateway", "--rollback", rev, *extra], capture_output=True, text=True,
                              env=env, cwd=ROOT, stdin=subprocess.DEVNULL, timeout=60)

    def test_a_rollback_target_with_max_scale_five_is_refused_before_traffic_moves(self):
        p = self.run_promote("gw-old")
        self.assertNotEqual(p.returncode, 0, p.stdout)
        self.assertIn("rollout cortex-gateway = 25 > budget 20", p.stderr + p.stdout)
        self.assertFalse([l for l in self.log() if l.startswith("M ")], "no traffic or tag change")
        p = self.run_promote("gw-old", "--check")
        self.assertNotEqual(p.returncode, 0)

    def test_every_build_deploy_script_refuses_a_candidate_of_an_absent_service_before_it_builds(self):
        """Nit: refuse_candidate_on_create runs before the build in every build-deploy script, not only in deploy-candidate.sh after it."""
        build = re.compile(r"^\s*(docker (buildx )?(build|push|imagetools)|gcloud builds submit|gcloud run (deploy|services update))", re.M)
        for svc in ("gateway", "mcp", "bento", "ui", "permify", "spicedb"):
            t = open(os.path.join(ROOT, "scripts", f"build-deploy-{svc}.sh")).read()
            i = t.index("refuse_candidate_on_create")
            m = build.search(t)
            self.assertTrue(m and i < m.start(), f"{svc}: refuse_candidate_on_create must precede the first build/deploy command")

    def get_registered(self, name, registry):
        env = dict(os.environ, CLOUD_SQL_CLIENTS_CONF=registry)
        return subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "lib", "cloud_sql_budget.py"), "get", "registered", name],
                              capture_output=True, text=True, env=env, cwd=ROOT, timeout=30)

    def test_registered_exit_codes_are_distinct(self):
        """Review item 8: 0 registered, 3 not registered, 1 (Abort: unreadable registry) is a failure and never "not registered"."""
        real = os.path.join(ROOT, "scripts", "config", "cloud-sql-clients.conf")
        self.assertEqual(self.get_registered("cortex-gateway", real).returncode, 0)
        self.assertEqual(self.get_registered("no-such-service", real).returncode, 3)
        bad = os.path.join(self.dir, "bad.conf")
        open(bad, "w").write("this is not a registry\n")
        r = self.get_registered("cortex-gateway", bad)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertEqual(self.get_registered("no-such-service", bad).returncode, 1, "a malformed registry never reads as not registered")

    def test_promote_rollback_aborts_on_a_malformed_registry(self):
        bad = os.path.join(self.dir, "bad.conf")
        open(bad, "w").write("this is not a registry\n")
        p = self.run_promote("gw-old", CLOUD_SQL_CLIENTS_CONF=bad)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("cannot read the Cloud SQL registry", p.stderr + p.stdout)
        self.assertFalse([l for l in self.log() if l.startswith("M ")], "nothing moved")


if __name__ == "__main__":
    unittest.main()
