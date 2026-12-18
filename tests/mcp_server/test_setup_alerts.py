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
        self.assertEqual(len(self.cfg["policies"]), 18)   # +1 deploy gate override audit (code review 2026-12-17, also covers CSQ_OVERRIDE); +1 shared-with-me view gaps; +3 saved link copy alerts; +1 guest link read timeout (D-109); +2 maintenance lock held twice, Cloud SQL num_backends >= 18 (budget spec rev 4); +2 spicedb service errors (5xx) and spicedb grpc failures (P1)

    def test_scheduled_jobs_have_absence_alerts(self):
        """RC-6: the 15-min share-expiry sweep alerts after 30 min without a success. No daily absence policy (D-73):
        Cloud Monitoring caps condition_absent at 23 h 30 min, shorter than the 24 h daily gap."""
        absent = {p["name"]: p["condition"]["conditionAbsent"] for p in self.cfg["policies"] if "conditionAbsent" in p["condition"]}
        self.assertEqual(absent["share-expiry job not succeeding"]["duration"], "1800s")
        self.assertNotIn("daily maintenance job not started", absent)
        for a in absent.values():
            self.assertIn("cortex-maintenance", a["filter"])
            self.assertIn('metric.label.result="succeeded"', a["filter"])
        for p in self.cfg["policies"]:
            if "conditionAbsent" in p["condition"]:
                self.assertNotIn("rate_limit", p)
                body = setup_alerts.policy_body(self.cfg, p, "chan", None)
                self.assertIn("conditionAbsent", body["conditions"][0])

    def test_absence_durations_within_cloud_monitoring_limit(self):
        """Cloud Monitoring rejects condition_absent durations longer than 23 h 30 min (HTTP 400, 2026-12-16)."""
        for p in self.cfg["policies"]:
            ca = p["condition"].get("conditionAbsent")
            if ca:
                self.assertLessEqual(int(ca["duration"].rstrip("s")), 84600, p["name"])

    def test_maintenance_steps_are_independent_and_fail_loudly(self):
        """RC-7: a failed step does not skip the others and the run exits non-zero if ANY step failed. The logic is in the single entry
        (cortex-gateway/scripts/maintenance_run.js, tested by tests/verify_maintenance_run.js); the deploy script only names it."""
        js = open(os.path.join(ROOT, "cortex-gateway", "scripts", "maintenance_run.js")).read()
        self.assertIn("if ((await runStep(s.script, args, childEnv)) !== 0) rc = 1;", js)
        self.assertNotIn("break;", js.split("// --- the work ---")[1])
        sh = open(os.path.join(ROOT, "scripts", "deploy-maintenance-job.sh")).read()
        self.assertNotIn("|| rc=1", sh)
        self.assertNotIn("retention_purge.js $MAINTENANCE_FLAG &&", sh)

    def test_both_scheduler_bodies_and_every_manual_path_go_through_the_one_entry(self):
        """Budget spec rev 4 s.5: registry concurrency 1 holds only because EVERY run takes the advisory lock in maintenance_run.js."""
        sh = open(os.path.join(ROOT, "scripts", "deploy-maintenance-job.sh")).read()
        entry = open(os.path.join(ROOT, "scripts", "config", "maintenance_entry.sh")).read()
        self.assertIn("exec node scripts/maintenance_run.js", entry)                                # the one text every path runs (new image: the single entry)
        self.assertIn("maintenance_entry.sh", sh)
        self.assertIn('scheduler_body daily', sh)                                                    # the daily scheduler body
        self.assertIn('scheduler_body frequent', sh)                                                 # the */15 scheduler body
        self.assertEqual(sh.count("node scripts/"), 0, "no step is started outside the entry")
        self.assertIn("CSQ_DEPLOYING=cortex-maintenance", sh)
        self.assertIn("DB_POOL_MAX=1", sh)
        ob = open(os.path.join(ROOT, "scripts", "authz-outbox.sh")).read()
        self.assertIn("maintenance_entry.sh", ob)
        self.assertIn("--mode=admin", ob)                                                            # --cloud
        self.assertIn("DB_POOL_MAX=1 node scripts/maintenance_run.js --mode=admin", ob)              # laptop
        self.assertNotIn("node scripts/authz_outbox_admin.js", ob)
        cfg = json.load(open(os.path.join(ROOT, "cortex-gateway", "config", "maintenance.json")))
        self.assertEqual(cfg["child_env"], {"DB_POOL_MAX": "1"})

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
                        ' "run services describe"*) echo \'{"status":{"traffic":[{"revisionName":"rev-1","percent":100},{"revisionName":"old","percent":0}]}}\';;\n "run jobs describe"*) case "$4" in cortex-maintenance) i=cortex-gateway;; cortex-finops-push) i=cortex-mcp;; permify-migrate) i=cortex-permify;; spicedb-migrate) i=cortex-spicedb;; *) i=$4;; esac; echo \'{"spec":{"template":{"spec":{"template":{"spec":{"containers":[{"image":"reg/\'$i\'@sha256:aaa"}]}}}}}}\';;\n "run revisions describe"*) echo img@sha256:aaa;;\n'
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

    def test_connections_policy_sums_the_databases_of_the_instance(self):
        """num_backends is one series PER DATABASE: the budget is the instance total, so the policy sums them, grouped by instance (REDUCE_MAX saw one database only)."""
        p = [x for x in self.cfg["policies"] if "connections near" in x["name"]][0]
        ct = p["condition"]["conditionThreshold"]
        agg = ct["aggregations"][0]
        self.assertEqual(agg["crossSeriesReducer"], "REDUCE_SUM")
        self.assertEqual(agg["groupByFields"], ["resource.label.database_id"])
        self.assertEqual(agg["perSeriesAligner"], "ALIGN_MAX")
        self.assertEqual(ct["thresholdValue"], 17)
        body = setup_alerts.policy_body(self.cfg, p, "chan", None)
        sent = body["conditions"][0]["conditionThreshold"]["aggregations"][0]
        self.assertEqual((sent["crossSeriesReducer"], sent["groupByFields"]), ("REDUCE_SUM", ["resource.label.database_id"]))

    def test_failed_marker_handles_missing_retries(self):
        js = open(os.path.join(ROOT, "cortex-gateway", "scripts", "maintenance_run.js")).read()
        cfg = open(os.path.join(ROOT, "cortex-gateway", "config", "maintenance.json")).read()
        self.assertIn("unset or not a number", cfg)           # the marker text is data (maintenance.json), not a string in code
        self.assertNotIn("unset or not a number", js)

    def test_daily_markers_started_ok_failed(self):
        sh = open(os.path.join(ROOT, "cortex-gateway", "config", "maintenance.json")).read() + open(os.path.join(ROOT, "cortex-gateway", "scripts", "maintenance_run.js")).read()
        for marker in ("started", "ok", "failed"):
            self.assertIn(f'"[MAINTENANCE-DAILY] {marker}"', sh)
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
        # D-109: the route calls the one extracted check (utils/graph_health.js), which keeps the same answer shape.
        index = open(os.path.join(ROOT, "cortex-gateway", "index.js")).read()
        self.assertIn("res.send(await checkGraphHealth())", index)
        health = open(os.path.join(ROOT, "cortex-gateway", "utils", "graph_health.js")).read()
        self.assertIn("neo4j: mcpHealth.neo4j === 'up' ? 'up' : 'down'", health)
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
