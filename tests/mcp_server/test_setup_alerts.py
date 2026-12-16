"""cortex-drive alert setup (RV-17): config consistency and dry-run safety. No network.

Run: .venv/bin/python -m unittest tests.mcp_server.test_setup_alerts
"""
import json
import os
import stat
import subprocess
import tempfile
import sys
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import setup_alerts  # noqa: E402


class FakeApi(setup_alerts.Api):
    """Records calls; answers GETs from a dict; never touches the network."""
    def __init__(self, apply=False, state=None):
        super().__init__("cortex-drive-496915", apply=apply, token="test")
        self.calls, self.state = [], state or {}

    def call(self, method, url, body=None, write=False):
        self.calls.append((method, url, write))
        if write and not self.apply:
            return None
        if method == "GET":
            for key, value in self.state.items():
                if key in url:
                    return value
            return None
        return {"name": "projects/cortex-drive-496915/created/x"}


class AlertConfigTest(unittest.TestCase):
    def setUp(self):
        self.cfg = setup_alerts.load_config("cortex-drive-496915")

    def test_policies_are_prefixed_and_reference_known_metrics(self):
        names = {m["name"] for m in self.cfg["log_metrics"]}
        for p in self.cfg["policies"]:
            c = p["condition"]
            if "conditionMatchedLog" in c:   # log-match: Cloud Monitoring requires a notification rate limit
                self.assertTrue(p.get("rate_limit"), p["name"])
                continue
            f = (c.get("conditionThreshold") or c["conditionAbsent"])["filter"]
            self.assertIn("resource.type=", f, f"{p['name']}: metric conditions must name a resource type")
            if "logging.googleapis.com/user/" in f:
                self.assertIn(f.split("user/")[1].split('"')[0], names, p["name"])
        self.assertTrue(self.cfg["policy_prefix"].startswith("cortex"))
        self.assertEqual(len(self.cfg["policies"]), 9)

    def test_scheduled_jobs_have_absence_alerts(self):
        """RC-6: share-expiry (15-min) alerts after 30 min without a success, the daily marker after 24 h 50 min (Cloud Monitoring: alignment period + duration <= 25 h; must exceed the 24 h gap)."""
        absent = {p["name"]: p["condition"]["conditionAbsent"] for p in self.cfg["policies"] if "conditionAbsent" in p["condition"]}
        self.assertEqual(absent["share-expiry job not succeeding"]["duration"], "1800s")
        d = absent["daily maintenance job not started"]
        self.assertEqual(d["duration"], "89400s")
        self.assertGreater(int(d["duration"].rstrip("s")), 24 * 3600, "must tolerate the 24 h gap between daily marker points")
        for a in absent.values():
            self.assertTrue("cortex-maintenance" in a["filter"] or "cortex_maintenance_daily_started" in a["filter"])
            align = int(a["aggregations"][0]["alignmentPeriod"].rstrip("s"))
            self.assertLessEqual(align + int(a["duration"].rstrip("s")), 25 * 3600)
            if "cortex_maintenance_daily_started" not in a["filter"]:
                self.assertIn('metric.label.result="succeeded"', a["filter"])
        for p in self.cfg["policies"]:
            if "conditionAbsent" in p["condition"]:
                self.assertNotIn("rate_limit", p)
                body = setup_alerts.policy_body(self.cfg, p, "chan", None)
                self.assertIn("conditionAbsent", body["conditions"][0])

    def test_daily_absence_uses_its_own_marker_metric(self):
        names = {m["name"]: m for m in self.cfg["log_metrics"]}
        self.assertIn("[MAINTENANCE-DAILY] started", names["cortex_maintenance_daily_started"]["filter"])
        sh = open(os.path.join(ROOT, "scripts", "deploy-maintenance-job.sh")).read()
        self.assertIn('echo "[MAINTENANCE-DAILY] started"', sh)
        self.assertLess(sh.index("[MAINTENANCE-DAILY] started"), sh.index("node scripts/retention_purge.js $MAINTENANCE_FLAG"),
                        "marker is printed at the start of the chain")
        self.assertTrue(any(p["name"] == "job failed" for p in self.cfg["policies"]), "a failed chain has its own alert")
        daily = [p for p in self.cfg["policies"] if p["name"] == "daily maintenance job not started"][0]
        self.assertIn("cortex_maintenance_daily_started", daily["condition"]["conditionAbsent"]["filter"])

    def test_maintenance_steps_are_independent_and_fail_loudly(self):
        """RC-7: no `;` swallowing or `&&` skipping; every step sets rc and the job exits non-zero if any failed."""
        sh = open(os.path.join(ROOT, "scripts", "deploy-maintenance-job.sh")).read()
        self.assertEqual(sh.count("|| rc=1"), 5)
        self.assertEqual(sh.count("exit $rc"), 2)
        self.assertNotIn("retention_purge.js $MAINTENANCE_FLAG &&", sh)
        self.assertNotIn("relay_authz_outbox.js;", sh)

    def test_promotion_only_via_promote_script_and_retention_checks_live_tag(self):
        """RC-2: no bare update-traffic promotion advice; retention --apply refuses without the live tag."""
        cand = open(os.path.join(ROOT, "scripts", "deploy-candidate.sh")).read()
        self.assertIn("scripts/promote.sh", cand)
        self.assertNotIn("update-traffic <service> --to-latest", cand)
        ret = open(os.path.join(ROOT, "scripts", "apply-image-retention.sh")).read()
        self.assertIn("check_live_tags", ret)
        self.assertIn("refusing --apply", ret)
        self.assertIn("serving_revisions", ret)
        self.assertNotIn("cortex-gateway cortex-mcp", ret)
        conf = open(os.path.join(ROOT, "scripts", "config", "cloud-run-services.conf")).read()
        self.assertIn("cortex-permify", conf)

    def test_retention_apply_refused_without_live_tag_stubbed_gcloud(self):
        """RC-2 behaviour: stub gcloud; a serving digest without the live tag blocks --apply (policy never set)."""
        with tempfile.TemporaryDirectory() as d:
            stub = os.path.join(d, "gcloud")
            log = os.path.join(d, "log")
            with open(stub, "w") as f:
                f.write('#!/bin/bash\necho "$*" >> "$STUB_LOG"\ncase "$*" in\n'
                        ' "run services describe"*) echo \'{"status":{"traffic":[{"revisionName":"rev-1","percent":100},{"revisionName":"old","percent":0}]}}\';;\n "run jobs describe"*) echo \'{"spec":{"template":{"spec":{"template":{"spec":{"containers":[{"image":"reg/cortex-gateway@sha256:aaa"}]}}}}}}\';;\n "run revisions describe"*) echo img@sha256:aaa;;\n'
                        ' "artifacts docker images describe"*) echo img@sha256:${LIVE_DIGEST};;\n "artifacts docker tags list"*) echo \'[{"tag":"projects/p/tags/live","version":"projects/p/versions/sha256:\'${LIVE_DIGEST}\'"},{"tag":"projects/p/tags/zzz","version":"projects/p/versions/sha256:other"}]\';;\nesac\n')
            os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)
            def run(live):
                env = dict(os.environ, PATH=d + os.pathsep + os.environ["PATH"], PROJECT_ID="p", REGION="r",
                           REGISTRY="reg", STUB_LOG=log, LIVE_DIGEST=live)
                open(log, "w").close()
                r = subprocess.run(["bash", os.path.join(ROOT, "scripts", "apply-image-retention.sh"), "--apply"],
                                   env=env, capture_output=True, text=True)
                return r, open(log).read()
            r, calls = run("bbb")
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("refusing --apply", r.stderr)
            self.assertNotIn("set-cleanup-policies", calls)
            r, calls = run("aaa")
            self.assertIn("job cortex-maintenance", r.stdout)
            self.assertIn("set-cleanup-policies", calls)
            self.assertIn("--format=json", calls)
            self.assertIn("cortex-permify", calls)

    def test_retention_job_referenced_by_tag_is_not_compared_to_a_digest(self):
        ret = open(os.path.join(ROOT, "scripts", "apply-image-retention.sh")).read()
        self.assertIn('"$base" = "${REGISTRY}/${img}"', ret)   # image must be this registry's image for the job
        self.assertIn("kept_by_prefix", ret)              # tagPrefixes are prefixes
        self.assertIn("docker tags list", ret)
        self.assertIn("'tags list' failed", ret)          # a failing tags list is reported, not read as "no tags"            # a digest is resolved to its tags
        self.assertIn('t="latest"', ret)                  # no tag means :latest
        self.assertIn("jq -r '.[] | select(.action.type", ret)   # kept tags read from the policy file
        self.assertIn("no jobs in", ret)   # a missing jobs list fails loudly
        self.assertNotIn("python3", ret + open(os.path.join(ROOT, "scripts", "lib", "cloud-run-traffic.sh")).read())

    def test_promote_refuses_split_traffic_stubbed_gcloud(self):
        """RC-2: promote.sh (also --tag-only) refuses when two revisions serve traffic; live/rollback name one revision."""
        with tempfile.TemporaryDirectory() as d:
            stub = os.path.join(d, "gcloud")
            with open(stub, "w") as f:
                f.write('#!/bin/bash\necho "$*" >> "$STUB_LOG"\ncase "$*" in\n "run services describe"*) echo \'{"status":{"traffic":'
                        '[{"revisionName":"r1","percent":60},{"revisionName":"r2","percent":40}]}}\';;\nesac\n')
            os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)
            env = dict(os.environ, PATH=d + os.pathsep + os.environ["PATH"], PROJECT_ID="p", REGION="r", REGISTRY="reg",
                       STUB_LOG=os.path.join(d, "log"))
            r = subprocess.run(["bash", os.path.join(ROOT, "scripts", "promote.sh"), "cortex-ui", "--tag-only"],
                               env=env, capture_output=True, text=True)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("refusing", r.stderr)
            self.assertNotIn("tags add", open(env["STUB_LOG"]).read())

    def test_setup_deletes_stale_prefixed_policies_and_metrics(self):
        """Stale items (in GCP, not in alerts.json) are listed in a dry run and deleted with --apply; others are untouched."""
        state = {"alertPolicies": {"alertPolicies": [
            {"name": "projects/x/alertPolicies/1", "displayName": self.cfg["policy_prefix"] + "daily maintenance job not succeeding",
             "userLabels": {"managed-by": "setup_alerts"}},
            {"name": "projects/x/alertPolicies/3", "displayName": self.cfg["policy_prefix"] + "hand-made, no label"},
            {"name": "projects/x/alertPolicies/2", "displayName": "someone else's policy", "userLabels": {"managed-by": "setup_alerts"}}]},
            "/metrics": {"metrics": [{"name": "cortex_maintenance_daily_ok", "description": self.cfg["managed_by_label"]["metric_description_prefix"] + "x"},
                                      {"name": "cortex_hand_made", "description": "mine"},
                                      {"name": "other_metric", "description": self.cfg["managed_by_label"]["metric_description_prefix"] + "x"}]}}
        for apply in (False, True):
            api = FakeApi(apply=apply, state=state)
            setup_alerts.setup(api, self.cfg, email="owner@example.com")
            deletes = [u for m, u, w in api.calls if m == "DELETE"]
            self.assertEqual(any("alertPolicies/1" in u for u in deletes), True)
            self.assertEqual(any("cortex_maintenance_daily_ok" in u for u in deletes), True)
            self.assertFalse(any("alertPolicies/2" in u or "alertPolicies/3" in u or "other_metric" in u or "hand_made" in u for u in deletes))

    def test_metric_body_adds_the_managed_by_prefix(self):
        m = self.cfg["log_metrics"][0]
        self.assertTrue(setup_alerts.metric_body(None, m, self.cfg)["description"].startswith(self.cfg["managed_by_label"]["metric_description_prefix"]))
        self.assertFalse(any("managed-by" in x["description"] for x in self.cfg["log_metrics"]))

    def test_failed_marker_handles_missing_retries(self):
        sh = open(os.path.join(ROOT, "scripts", "deploy-maintenance-job.sh")).read()
        self.assertIn("unset or not a number", sh)

    def test_daily_markers_started_ok_failed(self):
        sh = open(os.path.join(ROOT, "scripts", "deploy-maintenance-job.sh")).read()
        for marker in ("started", "ok", "failed"):
            self.assertIn(f'echo "[MAINTENANCE-DAILY] {marker}"', sh)
        failed = [p for p in self.cfg["policies"] if p["name"] == "daily maintenance chain failed"][0]
        self.assertIn("[MAINTENANCE-DAILY] failed", failed["condition"]["conditionMatchedLog"]["filter"])
        self.assertIn("CLOUD_RUN_TASK_ATTEMPT", sh)           # failed only on the last attempt
        self.assertIn("MAINTENANCE_MAX_RETRIES", sh)
        depth = [p for p in self.cfg["policies"] if "nested too deeply" in p["name"]][0]
        self.assertIn("ancestor_depth_exceeded", depth["condition"]["conditionMatchedLog"]["filter"])
        for p in self.cfg["policies"]:
            self.assertEqual(setup_alerts.policy_body(self.cfg, p, "c", None)["userLabels"], {"managed-by": "setup_alerts"})
        self.assertTrue(failed.get("rate_limit"))

    def test_error_codes_match_the_gateway_classes(self):
        classes = json.load(open(os.path.join(ROOT, "cortex-gateway", "config", "user_errors.json")))["classes"]
        for p in self.cfg["policies"]:
            f = json.dumps(p["condition"])
            for code in ("ai_unavailable", "internal", "timeout", "ai_busy"):
                if f'"{code}"' in f:
                    self.assertIn(code, classes)

    def test_uptime_match_is_what_system_status_returns(self):
        # GET /api/system-status: res.send({ mcp: 'up', neo4j: ... }) → compact JSON, so the match must have no spaces.
        self.assertEqual(self.cfg["uptime_check"]["content"], '"neo4j":"up"')
        index = open(os.path.join(ROOT, "cortex-gateway", "index.js")).read()
        self.assertIn("neo4j: mcpHealth.neo4j === 'up' ? 'up' : 'down'", index)
        self.assertGreaterEqual(len(self.cfg["uptime_check"]["regions"]), 3)   # Cloud Monitoring needs at least 3

    def test_project_is_filled_in_the_denied_filter(self):
        f = next(p for p in self.cfg["policies"] if p["name"] == "service account denied")["condition"]["conditionMatchedLog"]["filter"]
        self.assertIn(r"@cortex-drive-496915\.iam\.gserviceaccount\.com$", f)
        self.assertNotIn("{{PROJECT}}", json.dumps(self.cfg))
        with self.assertRaises(SystemExit):
            setup_alerts.load_config("bad.project")


class DryRunTest(unittest.TestCase):
    def setUp(self):
        self.cfg = setup_alerts.load_config("cortex-drive-496915")

    def writes(self, api):
        return [c for c in api.calls if c[2]]

    def test_setup_dry_run_makes_no_writes_and_needs_no_email(self):
        api = FakeApi(apply=False)
        setup_alerts.setup(api, self.cfg, email=None)
        self.assertTrue(self.writes(api))                                 # it says what it would do …
        self.assertTrue(all(m == "GET" for m, _, w in api.calls if not w))  # … and only reads

    def test_apply_needs_the_owner_email(self):
        with self.assertRaises(SystemExit):
            setup_alerts.setup(FakeApi(apply=True), self.cfg, email=None)

    def test_update_never_reenables_a_switched_off_policy(self):
        pols = {"alertPolicies": [{"name": f"projects/p/alertPolicies/{i}", "displayName": "cortex: " + p["name"],
                                   "enabled": False} for i, p in enumerate(self.cfg["policies"])]}
        api = FakeApi(apply=True, state={"alertPolicies": pols, "notificationChannels": {"notificationChannels": [
            {"name": "projects/p/notificationChannels/1", "type": "email", "displayName": self.cfg["channel_display_name"],
             "labels": {"email_address": "owner@example.com"}}]}})
        sent = []
        orig = api.call
        api.call = lambda m, u, body=None, write=False: (sent.append((m, u, body)), orig(m, u, body, write))[1]
        setup_alerts.setup(api, self.cfg, email="owner@example.com")
        patches = [b for m, u, b in sent if m == "PATCH"]
        self.assertEqual(len(patches), len(self.cfg["policies"]))
        self.assertTrue(all("enabled" not in b for b in patches))

    def test_remove_matches_only_our_names(self):
        state = {"alertPolicies": {"alertPolicies": [
            {"name": "projects/p/alertPolicies/1", "displayName": "cortex: job failed"},
            {"name": "projects/p/alertPolicies/2", "displayName": "finops: alert raised"}]}}
        api = FakeApi(apply=False, state=state)
        setup_alerts.remove(api, self.cfg)
        deleted = [u for m, u, w in api.calls if m == "DELETE"]
        self.assertTrue(any("alertPolicies/1" in u for u in deleted))
        self.assertFalse(any("alertPolicies/2" in u for u in deleted))

    def test_snooze_takes_a_duration(self):
        with self.assertRaises(SystemExit):
            setup_alerts.snooze(FakeApi(), self.cfg, "forever")
        api = FakeApi(apply=False)
        setup_alerts.snooze(api, self.cfg, "2h")   # no policies yet: nothing to snooze, no write
        self.assertFalse(any(m == "POST" for m, u, w in api.calls))
        state = {"alertPolicies": {"alertPolicies": [{"name": "projects/p/alertPolicies/1", "displayName": "cortex: job failed"}]}}
        api = FakeApi(apply=False, state=state)
        setup_alerts.snooze(api, self.cfg, "2h")
        self.assertTrue(any(m == "POST" and "snoozes" in u for m, u, w in api.calls))

    def test_wrapper_and_no_email_in_repo(self):
        sh = open(os.path.join(ROOT, "scripts", "setup-alerts.sh")).read()
        self.assertIn("scripts/setup_alerts.py", sh)
        for path in ("scripts/alerts.json", "scripts/setup_alerts.py", "scripts/setup-alerts.sh"):
            self.assertNotRegex(open(os.path.join(ROOT, path)).read(), r"[\w.]+@(gmail\.com|cortex-drive\.com)")


if __name__ == "__main__":
    unittest.main()
