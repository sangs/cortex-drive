"""scripts/spicedb/schema-job.sh (the SpiceDB schema Cloud Run job) and its provisioning against a STUB gcloud: no cloud call is made.
The job's own logic (diff, dry run, apply, log line) is tested in cortex-gateway/tests/verify_spicedb_schema.js with a stub client."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_spicedb_scripts import Base, ROOT, conf  # noqa: E402

SCHEMA = "scripts/spicedb/authorization_schema.zed"
JOB = conf("SPICEDB_SCHEMA_JOB")
SA = conf("SPICEDB_SCHEMA_SA_ID")
DIGEST = "us-central1-docker.pkg.dev/stub-project/cortex-images/cortex-gateway@sha256:" + "b" * 64
JOBCFG = json.load(open(os.path.join(ROOT, "cortex-gateway", "config", "spicedb_schema_job.json")))


class SchemaJob(Base):
    def setUp(self):
        super().setUp()
        # a throw-away git repo holding a copy of scripts/: the deploy refuses a schema that differs from HEAD, so the tests control HEAD
        self.repo = os.path.join(self.dir, "repo")
        shutil.copytree(os.path.join(ROOT, "scripts"), os.path.join(self.repo, "scripts"), ignore=shutil.ignore_patterns("__pycache__"))
        os.makedirs(os.path.join(self.repo, "cortex-gateway", "config"))
        shutil.copy(os.path.join(ROOT, "cortex-gateway", "config", "spicedb_schema_job.json"), os.path.join(self.repo, "cortex-gateway", "config"))
        self.git("init", "-q")
        self.commit_all("x")
        self.on_release_branch()
        self.zed_pass()

    def commit_all(self, msg):
        self.git("add", "-A")
        self.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg)
        self.commit = self.git("rev-parse", "HEAD").stdout.strip()

    def on_release_branch(self):   # what `git fetch` would leave: origin/<integration branch> at HEAD
        self.git("update-ref", "refs/remotes/origin/" + conf("SPICEDB_SCHEMA_RELEASE_BRANCH"), "HEAD")

    def git(self, *a):
        return subprocess.run(["git", "-C", self.repo, *a], capture_output=True, text=True, check=True)

    def zed_pass(self, code=0, text=""):
        p = os.path.join(self.bin, "zed")
        with open(p, "w") as f:
            f.write(f"#!/bin/bash\necho 'zed {{$*}}' >> \"$STUB_DIR/zed-ran\"\n[ -n \"{text}\" ] && echo '{text}'\nexit {code}\n")
        os.chmod(p, 0o755)

    def job(self, *args, existing="sa,service", **env):
        env.setdefault("GATEWAY_IMAGE", DIGEST)
        return self.run_script(os.path.join(self.repo, "scripts", "spicedb", "schema-job.sh"), *args, existing=existing, REPO=self.repo, **env)

    def m(self):
        return [l.split(" ", 2)[2] for l in self.mutating()]

    # ---- deploy ----
    def test_deploy_validates_first_then_deploys_with_the_git_text_commit_and_sha(self):
        p = self.job("--deploy")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(os.path.exists(os.path.join(self.dir, "zed-ran")), "the truth table ran")
        deploy = [c for c in self.m() if c.startswith("run jobs deploy")]
        self.assertEqual(len(deploy), 1)
        d = deploy[0]
        data = open(os.path.join(self.repo, SCHEMA), "rb").read()
        for frag in (f"run jobs deploy {JOB}", f"--image {DIGEST}", f"--service-account {SA}@stub-project.iam.gserviceaccount.com", "--command node", f"--args {conf('SPICEDB_SCHEMA_ENTRY')}",
                     "--max-retries 0", "AUTHZ_ENGINE_URL=cortex-spicedb-stub.a.run.app:443", f"SPICEDB_SCHEMA_SHA256={hashlib.sha256(data).hexdigest()}",
                     f"SPICEDB_SCHEMA_GIT_COMMIT={self.commit}", "--set-secrets SPICEDB_PRESHARED_KEY=spicedb-preshared-key:latest"):
            self.assertIn(frag, d)
        import base64
        self.assertIn("SPICEDB_SCHEMA_B64=" + base64.b64encode(data).decode(), d)
        self.assertNotIn("SPICEDB_SCHEMA_APPLY", d, "the job's default is a dry run: apply is a per-execution override")
        self.assertNotIn("PSKFROMSECRET", d)
        self.assertNotIn("--set-cloudsql-instances", d, "the job touches no Cloud SQL")
        self.assertFalse([c for c in self.m() if "add-iam-policy-binding" in c], "no IAM change here: provision.sh owns identities")
        self.assertFalse([c for c in self.m() if " execute " in c], "deploy runs nothing")

    def test_a_tag_instead_of_a_digest_is_refused(self):
        p = self.job("--deploy", GATEWAY_IMAGE="us-central1-docker.pkg.dev/stub-project/cortex-images/cortex-gateway:latest")
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(self.mutating(), [])

    def test_a_schema_that_differs_from_head_is_refused(self):
        open(os.path.join(self.repo, SCHEMA), "a").write("\n// local edit\n")
        p = self.job("--deploy")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("differs from HEAD", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_a_failing_truth_table_blocks_the_deploy(self):
        self.zed_pass(code=1, text="case 3 failed")
        p = self.job("--deploy")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("truth table failed", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_a_skipped_validation_is_not_a_pass(self):
        os.remove(os.path.join(self.bin, "zed"))
        os.remove(os.path.join(self.bin, "docker"))
        p = self.job("--deploy", PATH=self.bin + os.pathsep + "/usr/bin:/bin")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("validation was skipped", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_the_identity_and_the_service_must_exist_first(self):
        p = self.job("--deploy", existing="service")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("provision.sh --apply", p.stderr)
        p = self.job("--deploy", existing="sa")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("build-deploy-spicedb.sh", p.stderr)
        self.assertEqual(self.mutating(), [])

    # ---- run ----
    def test_run_is_a_dry_run_by_default_and_apply_is_a_per_execution_override(self):
        self.live.raw_job(JOB, {"metadata": {"name": JOB}})
        p = self.job("--run")
        self.assertEqual(p.returncode, 0, p.stderr)
        ex = [c for c in self.m() if c.startswith("run jobs execute")]
        self.assertEqual(len(ex), 1)
        self.assertIn("--wait", ex[0])
        self.assertIn("--update-env-vars SPICEDB_SCHEMA_APPLY=0", ex[0], "a dry run always says so explicitly")
        self.assertTrue(any("logging read" in l for l in self.log()), "the run's log is shown")
        os.remove(os.path.join(self.dir, "log"))
        p = self.job("--run", "--apply")
        self.assertEqual(p.returncode, 0, p.stderr)
        ex = [c for c in self.m() if c.startswith("run jobs execute")]
        self.assertIn("--update-env-vars SPICEDB_SCHEMA_APPLY=1", ex[0])
        self.assertFalse([c for c in self.m() if c.startswith("run jobs update") or c.startswith("run jobs deploy")], "apply never changes the stored job")

    def test_a_stored_apply_variable_blocks_every_run(self):
        self.live.raw_job(JOB, {"metadata": {"name": JOB}, "spec": {"template": {"spec": {"template": {"spec": {"containers": [{"env": [{"name": "SPICEDB_SCHEMA_APPLY", "value": "1"}]}]}}}}}})
        for args in (("--run",), ("--run", "--apply")):
            p = self.job(*args)
            self.assertNotEqual(p.returncode, 0)
            self.assertIn("stored env", p.stderr)
            self.assertEqual(self.mutating(), [], "nothing is executed")

    def test_head_must_be_on_the_integration_branch_unless_audited_override(self):
        open(os.path.join(self.repo, "other.txt"), "w").write("x")
        self.commit_all("not merged")   # origin/<branch> stays on the older commit
        p = self.job("--deploy")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("not reachable from origin/", p.stderr)
        self.assertEqual(self.mutating(), [])
        p = self.job("--deploy", SKIP_SCHEMA_BRANCH_CHECK="true")   # no reason: refused
        self.assertNotEqual(p.returncode, 0)
        p = self.job("--deploy", SKIP_SCHEMA_BRANCH_CHECK="true", SKIP_SCHEMA_BRANCH_CHECK_REASON="owner-approved hotfix of the schema")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(any("logging write cortex-deploy-override" in l for l in self.log()), "the override is audited")
        self.assertTrue(any(c.startswith("run jobs deploy") for c in self.m()))

    def test_a_missing_origin_branch_is_refused(self):
        self.git("update-ref", "-d", "refs/remotes/origin/" + conf("SPICEDB_SCHEMA_RELEASE_BRANCH"))
        p = self.job("--deploy")
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(self.mutating(), [])

    def test_a_schema_over_the_size_limit_is_refused(self):
        path = os.path.join(self.repo, "cortex-gateway", "config", "spicedb_schema_job.json")
        c = json.load(open(path)); c["max_schema_bytes"] = 100
        json.dump(c, open(path, "w"))
        self.commit_all("small limit"); self.on_release_branch()
        p = self.job("--deploy")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("larger than 100 bytes", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_a_failed_run_still_prints_the_log_and_exits_non_zero(self):
        self.live.raw_job(JOB, {"metadata": {"name": JOB}})
        p = self.job("--run", "--apply", STUB_FAIL="jobs execute")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("FAILED", p.stderr)

    def test_run_without_a_deployed_job_fails_loudly(self):
        p = self.job("--run")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("--deploy first", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_apply_belongs_to_run_only(self):
        for args in (("--deploy", "--apply"), ("--apply",), ()):
            self.assertNotEqual(self.job(*args).returncode, 0)

    # ---- promote.sh follow ----
    def test_image_only_updates_only_the_image_and_a_missing_job_is_a_note(self):
        p = self.job("--image-only")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("not deployed yet", p.stdout)
        self.assertEqual(self.mutating(), [])
        self.live.raw_job(JOB, {"metadata": {"name": JOB}})
        p = self.job("--image-only")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.m(), [f"run jobs update {JOB} --image {DIGEST} --region us-central1 --project stub-project"])

    def test_the_job_follows_the_gateway_in_the_jobs_registry(self):
        rows = [l.split() for l in open(os.path.join(ROOT, "scripts", "config", "cloud-run-jobs.conf")) if l.strip() and not l.startswith("#")]
        row = next(r for r in rows if r[0] == JOB)
        self.assertEqual(row[1:6], ["cortex-gateway", "cortex-gateway", "spicedb/schema-job.sh", "GATEWAY_IMAGE", "--image-only"])
        self.assertTrue(os.path.exists(os.path.join(ROOT, "scripts", row[3])))

    # ---- config and provisioning ----
    def test_env_names_and_tag_match_the_job_contract(self):
        env = JOBCFG["env"]
        for k, v in (("schema_b64", "ENV_B64"), ("schema_sha256", "ENV_SHA256"), ("git_commit", "ENV_COMMIT"), ("apply", "ENV_APPLY")):
            self.assertEqual(conf(f"SPICEDB_SCHEMA_{v}"), env[k])
        self.assertEqual(conf("SPICEDB_SCHEMA_APPLY_VALUE"), JOBCFG["apply_value"])
        self.assertEqual(conf("SPICEDB_SCHEMA_LOG_TAG"), JOBCFG["log_tag"])

    def test_the_schema_identity_is_provisioned_least_privilege(self):
        self.assertIn("${SPICEDB_SCHEMA_SA_ID}", conf("SPICEDB_CALLER_SA_IDS").split(), "listed caller: invoker on the service + preshared key accessor")
        p = self.run_script("scripts/spicedb/provision.sh", "--apply")
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        self.assertTrue(any(c.startswith(f"iam service-accounts create {SA} ") for c in m))
        mine = [c for c in m if f"serviceAccount:{SA}@" in c]
        self.assertEqual(len(mine), 1, mine)
        self.assertIn("secrets add-iam-policy-binding spicedb-preshared-key", mine[0])
        self.assertFalse([c for c in m if "projects add-iam-policy-binding" in c and SA in c], "no project role")
        self.assertFalse([c for c in m if f"add-iam-policy-binding {conf('SPICEDB_URI_SECRET')}" in c and SA in c], "not the database URI")
        self.setUp()
        p = self.run_script("scripts/spicedb/provision.sh", "--apply", existing=",".join(["sa", "role", f"secret:{conf('SPICEDB_PSK_SECRET')}", f"secret:{conf('SPICEDB_URI_SECRET')}", "db", "user", "secretiam", "job", "service"]))
        inv = [l for l in self.mutating() if "run services add-iam-policy-binding" in l and f"serviceAccount:{SA}@" in l]
        self.assertEqual(len(inv), 1, "run.invoker on cortex-spicedb for the schema identity")

    def test_the_gateway_image_carries_the_job_entry(self):
        docker = open(os.path.join(ROOT, "cortex-gateway", "Dockerfile")).read()
        self.assertIn("cortex-gateway/" + conf("SPICEDB_SCHEMA_ENTRY"), docker)
        self.assertTrue(os.path.exists(os.path.join(ROOT, "cortex-gateway", conf("SPICEDB_SCHEMA_ENTRY"))))


if __name__ == "__main__":
    unittest.main()
