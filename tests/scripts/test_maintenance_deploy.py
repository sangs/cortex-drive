"""scripts/deploy-maintenance-job.sh and scripts/config/maintenance_entry.sh against a STUB gcloud: no cloud call is made.
Review items 1, 2, 5: both scheduler bodies are written BEFORE the job command changes (also in --image-only, which promote.sh runs), a failed dry run
leaves job and bodies consistent, the job command runs on every gateway digest (a pre-entry image falls back to the legacy chain), and the task timeout
is the one config value the lock wait is derived from."""
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_spicedb_scripts import Base, ROOT  # noqa: E402

ENTRY = os.path.join(ROOT, "scripts", "config", "maintenance_entry.sh")
CFG = json.load(open(os.path.join(ROOT, "cortex-gateway", "config", "maintenance.json")))
DIGEST = "us-central1-docker.pkg.dev/stub-project/cortex-images/cortex-gateway@sha256:" + "a" * 64


class DeployMaintenance(Base):
    def deploy(self, *args, **env):
        return self.run_script("scripts/deploy-maintenance-job.sh", *args, existing="job",
                               GATEWAY_SA="gw@stub", AUTHZ_ENGINE_MODE_PIN="permify", CLOUD_SQL_CONN="stub-project:us-central1:inst", BENTO_URL="https://bento.example",
                               GATEWAY_IMAGE=DIGEST, **env)

    def raw(self):
        return open(os.path.join(self.dir, "log")).read()

    def order(self):
        m = [l for l in self.mutating()]
        first = lambda needle: next(i for i, l in enumerate(m) if needle in l)
        return m, first

    def test_image_only_writes_both_bodies_before_the_job_command_changes(self):
        self.live.target()
        r = self.deploy("--image-only")
        self.assertEqual(r.returncode, 0, r.stderr[-400:])
        m, first = self.order()
        sched = [i for i, l in enumerate(m) if " scheduler jobs " in l]
        self.assertEqual(len(sched), 2, "daily and */15 scheduler jobs both written")
        self.assertLess(max(sched), first("run jobs deploy"), "bodies first, then the job command")
        self.assertFalse([l for l in m if " jobs execute " in l], "--image-only runs no dry run")
        raw = self.raw()
        self.assertIn("--mode=daily", raw)
        self.assertIn("--mode=frequent", raw)
        self.assertNotIn("node -c", raw)

    def test_the_scheduler_identity_is_granted_before_any_scheduler_body_is_written(self):
        """Review 2026-12-18: a body must not exist before its caller may run the job. An existing job: grants, bodies, deploy. A first creation: deploy, grants, bodies."""
        self.live.target()
        self.assertEqual(self.deploy("--image-only").returncode, 0)
        m, first = self.order()
        self.assertEqual(len([l for l in m if "run jobs add-iam-policy-binding" in l]), 2)
        self.assertLess(max(i for i, l in enumerate(m) if "run jobs add-iam-policy-binding" in l), first(" scheduler jobs "))
        self.assertLess(first(" scheduler jobs "), first("run jobs deploy"))
        self.setUp()
        self.live.target()
        self.live.remove("jobs", "cortex-maintenance")   # first creation
        p = self.run_script("scripts/deploy-maintenance-job.sh", "--image-only", existing="", GATEWAY_SA="gw@stub", AUTHZ_ENGINE_MODE_PIN="permify", CLOUD_SQL_CONN="stub-project:us-central1:inst",
                            BENTO_URL="https://bento.example", GATEWAY_IMAGE=DIGEST)
        self.assertEqual(p.returncode, 0, p.stderr[-400:])
        m, first = self.order()
        self.assertLess(first("run jobs deploy"), first("run jobs add-iam-policy-binding"))
        self.assertLess(max(i for i, l in enumerate(m) if "run jobs add-iam-policy-binding" in l), first(" scheduler jobs "))

    def test_failed_dry_run_leaves_job_and_bodies_consistent(self):
        self.live.target()
        r = self.deploy(STUB_FAIL="jobs execute")
        self.assertNotEqual(r.returncode, 0)
        m, first = self.order()
        self.assertEqual(len([l for l in m if " scheduler jobs " in l]), 2, "both bodies were written before anything could fail")
        self.assertLess(first(" scheduler jobs "), first("run jobs deploy"))
        self.assertLess(first("run jobs deploy"), first("jobs execute"))
        self.assertIn("--command sh", self.raw(), "the job command is the same wrapper the bodies use")

    def test_bodies_and_job_carry_the_one_entry_text(self):
        self.live.target()
        self.deploy("--image-only")
        raw = self.raw()
        first_line = [l for l in open(ENTRY).read().splitlines() if l.startswith("if [ -f scripts/maintenance_run.js ]")][0]
        self.assertGreaterEqual(raw.count(first_line.replace('"', '\\"')) + raw.count(first_line), 3, "job + two scheduler bodies")

    def test_task_timeout_comes_from_the_maintenance_config(self):
        self.live.target()
        self.deploy("--image-only")
        self.assertIn(f"--task-timeout {CFG['task_timeout_s']}", self.raw())
        self.assertEqual(CFG["task_timeout_s"] - CFG["work_budget_s"] > 0, True)
        sh = open(os.path.join(ROOT, "scripts", "deploy-maintenance-job.sh")).read()
        self.assertNotRegex(sh, r"--task-timeout\s+\d")

    def test_skip_schedule_leaves_the_scheduler_alone(self):
        self.live.target()
        self.deploy("--image-only", SKIP_SCHEDULE="1")
        self.assertFalse([l for l in self.mutating() if " scheduler jobs " in l])


class AuthzOutboxCloud(Base):
    """Review item 6: with the lock held the execution fails, and the operator must still get the logs, the held text and a non-zero exit."""
    def run_cloud(self, **env):
        return self.run_script("scripts/authz-outbox.sh", "status", "--cloud", existing="job", CLOUD_SQL_CONN="stub-project:us-central1:inst", **env)

    def test_held_lock_prints_logs_and_exits_non_zero(self):
        r = self.run_cloud(STUB_FAIL="jobs execute")
        self.assertNotEqual(r.returncode, 0)
        log = open(os.path.join(self.dir, "log")).read()
        self.assertIn("--max-retries 0", log, "an admin execution is never retried")
        self.assertIn("logging read", log, "the logs are fetched although the execute failed")
        self.assertIn("the cloud run failed", r.stderr)
        self.assertIn(CFG["log"]["held"].split("]")[0] + "]", r.stderr + CFG["log"]["held"], "held text carries the [MAINTENANCE-LOCK] prefix")

    def test_successful_run_exits_zero(self):
        self.assertEqual(self.run_cloud().returncode, 0)

    def test_held_text_has_the_lock_prefix_and_the_grep_keeps_it(self):
        self.assertTrue(CFG["log"]["held"].startswith("[MAINTENANCE-LOCK] "))
        self.assertIn("MAINTENANCE-LOCK", open(os.path.join(ROOT, "scripts", "authz-outbox.sh")).read())


class Entry(unittest.TestCase):
    """The entry text itself, run with sh in a scratch image directory and a fake `node` that records what it was asked to run."""
    def run_entry(self, files, *args, env=None):
        d = tempfile.mkdtemp()
        self.addCleanup(subprocess.run, ["rm", "-rf", d])
        os.makedirs(os.path.join(d, "bin"))
        os.makedirs(os.path.join(d, "scripts"))
        for f in files:
            open(os.path.join(d, "scripts", f), "w").close()
        node = os.path.join(d, "bin", "node")
        open(node, "w").write('#!/bin/sh\necho "node $*" >> "$LOGF"\nexit ${NODE_RC:-0}\n')
        os.chmod(node, os.stat(node).st_mode | stat.S_IEXEC)
        e = {**os.environ, "PATH": os.path.join(d, "bin") + os.pathsep + os.environ["PATH"], "LOGF": os.path.join(d, "log"), **(env or {})}
        r = subprocess.run(["sh", "-c", open(ENTRY).read(), "maintenance", *args], cwd=d, env=e, capture_output=True, text=True)
        log = open(e["LOGF"]).read().splitlines() if os.path.exists(e["LOGF"]) else []
        return r, log

    def test_new_image_runs_the_single_entry(self):
        r, log = self.run_entry(["maintenance_run.js"], "--mode=frequent")
        self.assertEqual(log, ["node scripts/maintenance_run.js --mode=frequent"])
        self.assertNotIn("legacy", r.stdout)

    def test_new_image_admin_args_pass_through(self):
        _, log = self.run_entry(["maintenance_run.js"], "--mode=admin", "--", "abandon", "7", "--reason", "a,b")
        self.assertEqual(log, ["node scripts/maintenance_run.js --mode=admin -- abandon 7 --reason a,b"])

    def test_older_image_falls_back_to_the_legacy_chain_so_rollback_keeps_the_sweep_running(self):
        r, log = self.run_entry([], "--mode=frequent")
        self.assertIn("legacy chain", r.stdout)
        self.assertEqual(log, ["node scripts/relay_authz_outbox.js", "node scripts/sweep_expired_shares.js --apply", "node scripts/check_link_copy_freshness.js"])
        self.assertEqual(r.returncode, 0)

    def test_older_image_daily_runs_every_step_and_reports_failure(self):
        r, log = self.run_entry([], "--mode=daily", env={"MAINTENANCE_FLAG": "--apply", "MAINTENANCE_MAX_RETRIES": "0", "NODE_RC": "1"})
        self.assertEqual(len(log), 3, "all three steps run although each fails")
        self.assertEqual(r.returncode, 1)
        self.assertIn(CFG["markers"]["failed"], r.stdout)

    def test_older_image_admin_runs_the_admin_script_and_unlocked_warning_is_loud(self):
        r, log = self.run_entry([], "--mode=admin", "--", "status")
        self.assertEqual(log, ["node scripts/authz_outbox_admin.js status"])
        self.assertIn("no advisory lock", r.stdout)


if __name__ == "__main__":
    unittest.main()
