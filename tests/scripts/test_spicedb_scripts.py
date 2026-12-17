"""P1 scripts (scripts/spicedb/provision.sh, scripts/build-deploy-spicedb.sh) against a STUB gcloud/docker on PATH: no cloud call is made.
The stub logs every call as `R <args>` (read) or `M <args>` (mutating), records stdin of mutating calls, and answers reads from STUB_EXISTING
(comma list: sa,role,secret:<name>,secretiam,db,user,service,invokeriam,job,image) and STUB_GW_MAX / STUB_PF_MAX."""
import os
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PROJECT, REGION = "stub-project", "us-central1"
CONF = open(os.path.join(ROOT, "scripts", "config", "spicedb.conf"), encoding="utf-8").read()

STUB = r'''#!/bin/bash
tool="$(basename "$0")"
args="$*"
ex=",${STUB_EXISTING:-},"
has() { [[ "$ex" == *",$1,"* ]]; }
mut=false
case "$tool" in
  docker) mut=true ;;
  *) case " $args " in *" create "*|*" delete "*|*" add-iam-policy-binding "*|*" remove-iam-policy-binding "*|*" deploy "*|*" update "*|*" execute "*|*" set-password "*) mut=true ;; esac ;;
esac
if $mut; then
  n=$(ls "$STUB_DIR"/stdin-* 2>/dev/null | wc -l | tr -d ' ')
  if [ ! -t 0 ]; then cat > "$STUB_DIR/stdin-$n" 2>/dev/null; fi
  echo "M $tool $args" >> "$STUB_DIR/log"
  if [ -n "${STUB_FAIL:-}" ] && [[ "$args" == *"$STUB_FAIL"* ]]; then echo "stub failure" >&2; exit 1; fi
  exit 0
fi
echo "R $tool $args" >> "$STUB_DIR/log"
case "$args" in
  *"iam service-accounts describe"*) has sa ;;
  *"projects get-iam-policy"*) has role && echo "roles/cloudsql.client" ;;
  *"secrets describe "*) name="${args#*secrets describe }"; name="${name%% *}"; has "secret:$name" ;;
  *"secrets get-iam-policy"*) has secretiam && echo "member" ;;
  *"secrets versions access"*) echo "postgresql://spicedb:PWFROMSECRET@/spicedb?host=/cloudsql/x" ;;
  *"sql databases describe"*) has db ;;
  *"sql users list"*) has user && echo "spicedb" ;;
  *"run services get-iam-policy"*) has invokeriam && echo "member" ;;
  *"run services describe cortex-gateway"*) echo "${STUB_GW_MAX-4}" ;;
  *"run services describe cortex-permify"*) echo "${STUB_PF_MAX-1}" ;;
  *"run services describe cortex-spicedb"*) has service || exit 1
      case "$args" in *"--format=json"*) j="${STUB_LIVE_JSON:-}"; [ -z "$j" ] && j='{}'; echo "$j" ;; *latestReadyRevisionName*) echo "cortex-spicedb-00001" ;; esac ;;
  *"run jobs describe"*) has job ;;
  *"artifacts docker images describe"*) has image || exit 1
      case "$args" in *image_summary.digest*) echo "${STUB_DIGEST:-sha256:9ea6df2d3cca23ed63aa7205639cf6babaaf1dc9a264ffb1f50c6455658fd6ba}" ;; esac ;;
  *) exit 0 ;;
esac
'''


def conf(name):
    m = re.search(r'^%s="?([^"\n#]*)"?' % name, CONF, re.M)
    return m.group(1).strip()


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.bin = os.path.join(self.dir, "bin")
        os.makedirs(self.bin)
        for t in ("gcloud", "docker"):
            p = os.path.join(self.bin, t)
            open(p, "w").write(STUB)
            os.chmod(p, 0o755)
        self.addCleanup(shutil.rmtree, self.dir, True)

    def run_script(self, script, *args, existing="", **env):
        e = {**os.environ, "PATH": self.bin + os.pathsep + os.environ["PATH"], "STUB_DIR": self.dir, "STUB_EXISTING": existing,
             "PROJECT_ID": PROJECT, "REGION": REGION, "REGISTRY": f"{REGION}-docker.pkg.dev/{PROJECT}/cortex-images", "REPO": ROOT}
        e.update({k: str(v) for k, v in env.items()})
        p = subprocess.run(["bash", os.path.join(ROOT, script), *args], capture_output=True, text=True, env=e, cwd=ROOT, stdin=subprocess.DEVNULL, timeout=60)
        return p

    def log(self):
        f = os.path.join(self.dir, "log")
        return open(f).read().splitlines() if os.path.exists(f) else []

    def mutating(self):
        return [l for l in self.log() if l.startswith("M ")]

    def stdins(self):
        return [open(os.path.join(self.dir, f)).read() for f in sorted(os.listdir(self.dir)) if f.startswith("stdin-")]


class ProvisionTest(Base):
    S = "scripts/spicedb/provision.sh"

    def test_dry_run_is_the_default_and_makes_no_mutating_call(self):
        for args in ((), ("--dry-run",)):
            p = self.run_script(self.S, *args)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertEqual(self.mutating(), [], "dry run changed something")
            self.assertIn("DRY RUN", p.stdout)
            self.assertIn("[plan] create service account", p.stdout)
            os.remove(os.path.join(self.dir, "log"))

    def test_apply_creates_in_order_and_everything_is_printed_as_a_plan_first(self):
        p = self.run_script(self.S, "--apply")
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        order = [next(i for i, c in enumerate(m) if frag in c) for frag in (
            "iam service-accounts create", "add-iam-policy-binding stub-project", f"secrets create {conf('SPICEDB_PSK_SECRET')}",
            f"sql databases create {conf('SPICEDB_DB')}", f"secrets create {conf('SPICEDB_URI_SECRET')}", "sql users create",
            f"secrets add-iam-policy-binding {conf('SPICEDB_URI_SECRET')}")]
        self.assertEqual(order, sorted(order), m)
        # one accessor binding for the spicedb SA on each secret, one PSK binding per caller; URI secret is NOT readable by any caller
        uri_bindings = [c for c in m if f"add-iam-policy-binding {conf('SPICEDB_URI_SECRET')}" in c]
        self.assertEqual(len(uri_bindings), 1)
        self.assertIn(f"serviceAccount:{conf('SPICEDB_SA_ID')}@", uri_bindings[0])
        callers = conf("SPICEDB_CALLER_SA_IDS").split()
        psk_bindings = [c for c in m if f"add-iam-policy-binding {conf('SPICEDB_PSK_SECRET')}" in c]
        self.assertEqual(len(psk_bindings), 1 + len(callers))
        for cid in callers:
            self.assertTrue(any(f"serviceAccount:{cid}@" in c for c in psk_bindings), cid)
        # the service does not exist yet: invoker bindings are deferred, not an error
        self.assertFalse(any("run services add-iam-policy-binding" in c for c in m))
        self.assertIn("deferred", p.stdout)

    def test_existing_resources_are_skipped_and_invoker_bindings_made_when_the_service_exists(self):
        p = self.run_script(self.S, "--apply", existing=f"sa,role,secret:{conf('SPICEDB_PSK_SECRET')},secret:{conf('SPICEDB_URI_SECRET')},db,user,secretiam,service")
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        self.assertEqual([c for c in m if "run services add-iam-policy-binding" not in c], [], "everything but the invoker bindings already exists")
        inv = [c for c in m if "run services add-iam-policy-binding" in c]
        self.assertEqual(len(inv), len(conf("SPICEDB_CALLER_SA_IDS").split()))
        self.assertTrue(all(f"--role {conf('SPICEDB_INVOKER_ROLE')}" in c and conf("SPICEDB_SERVICE") in c for c in inv))
        p2 = self.run_script(self.S, "--apply", existing=f"sa,role,secret:{conf('SPICEDB_PSK_SECRET')},secret:{conf('SPICEDB_URI_SECRET')},db,user,secretiam,service,invokeriam")
        self.assertEqual(len([l for l in self.mutating()]), len(inv), "a full re-run changes nothing more")

    def test_secret_values_never_reach_stdout_or_stderr(self):
        p = self.run_script(self.S, "--apply")
        out = p.stdout + p.stderr
        secrets = [s.strip() for s in self.stdins() if s.strip()]
        self.assertTrue(secrets, "the stub captured the piped secrets")
        self.assertTrue(any(s.startswith("postgresql://") for s in secrets))
        for s in secrets:
            self.assertNotIn(s, out)
            if s.startswith("postgresql://"):
                pw = s.split(":", 2)[2].split("@")[0]
                self.assertEqual(len(pw), int(conf("SPICEDB_DB_PASSWORD_LENGTH")))
                self.assertNotIn(pw, out)
                self.assertTrue(any(f"--password {pw}" in l for l in self.mutating()), "the database user gets the same password")
        # the password reaches no file: nothing but the stub's own files exist in the temp dir
        self.assertEqual({f for f in os.listdir(self.dir) if not f.startswith("stdin-")}, {"bin", "log"})

    def test_user_without_secret_fails_loudly_and_secret_without_user_recovers_from_the_secret(self):
        p = self.run_script(self.S, "--apply", existing="sa,role,db,user")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("password is unknown", p.stderr)
        self.setUp()
        p = self.run_script(self.S, "--apply", existing=f"sa,role,db,secret:{conf('SPICEDB_PSK_SECRET')},secret:{conf('SPICEDB_URI_SECRET')},secretiam")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(any("--password PWFROMSECRET" in l for l in self.mutating()))
        self.assertNotIn("PWFROMSECRET", p.stdout + p.stderr)

    def test_a_failing_step_stops_the_script(self):
        p = self.run_script(self.S, "--apply", STUB_FAIL="secrets create")
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse(any("sql users create" in l for l in self.mutating()), "nothing runs after the failure")

    def test_teardown_lists_every_created_resource(self):
        p = self.run_script(self.S)
        t = p.stdout.split("=== TEARDOWN")[1]
        for frag in (f"run services delete {conf('SPICEDB_SERVICE')}", f"run jobs delete {conf('SPICEDB_MIGRATE_JOB')}",
                     f"secrets delete {conf('SPICEDB_URI_SECRET')}", f"secrets delete {conf('SPICEDB_PSK_SECRET')}",
                     f"sql databases delete {conf('SPICEDB_DB')}", f"sql users delete {conf('SPICEDB_DB_USER')}",
                     "remove-iam-policy-binding", f"service-accounts delete {conf('SPICEDB_SA_ID')}@", "artifacts docker images delete"):
            self.assertIn(frag, t)

    def test_no_name_is_inline_in_the_scripts(self):
        text = open(os.path.join(ROOT, self.S)).read() + open(os.path.join(ROOT, "scripts/build-deploy-spicedb.sh")).read()
        for name in ("cortex-spicedb", "spicedb-migrate", "spicedb-datastore-uri", "spicedb-preshared-key", "cortex-openfga-db", "roles/cloudsql.client", "sha256:9ea6"):
            self.assertNotIn(name, re.sub(r"(?m)(^|\s)#[^\n]*", "", text), f"{name} must come from scripts/config/spicedb.conf")


class DeployTest(Base):
    S = "scripts/build-deploy-spicedb.sh"
    LIVE = "service,image"

    def test_check_changes_nothing_and_prints_guards(self):
        p = self.run_script(self.S, "--check", existing=self.LIVE)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.mutating(), [])
        for frag in ("Image pinned by digest", "Connection budget: gateway 4x2 + SpiceDB 5 + Permify 1x4 = 17 <= 20", "No credentials in plain env vars", "--check: all guards passed"):
            self.assertIn(frag, p.stdout)

    def test_deploy_flags_digest_secrets_and_no_latest_image(self):
        p = self.run_script(self.S, existing=self.LIVE)
        self.assertEqual(p.returncode, 0, p.stderr)
        deploy = next(l for l in self.mutating() if " run deploy " in l)
        for frag in ("--no-allow-unauthenticated", "--use-http2", "--cpu 1", "--memory 512Mi", "--min-instances 0", "--max-instances 1",
                     f"--add-cloudsql-instances {PROJECT}:{REGION}:{conf('SPICEDB_SQL_INSTANCE')}", "--args serve,--telemetry-endpoint=,--datastore-conn-pool-read-max-open=3,--datastore-conn-pool-write-max-open=2",
                     "--startup-probe grpc.port=50051", "SPICEDB_DATASTORE_CONN_URI=spicedb-datastore-uri:latest", "SPICEDB_GRPC_PRESHARED_KEY=spicedb-preshared-key:latest"):
            self.assertIn(frag, deploy)
        image = re.search(r"--image (\S+)", deploy).group(1)
        self.assertRegex(image, r"/cortex-spicedb@sha256:[0-9a-f]{64}$")
        self.assertNotIn(":latest", re.sub(r"=\S+:latest", "", deploy), "no :latest image reference (secret versions are not images)")
        self.assertFalse(any(" docker " in l or l.startswith("M docker") for l in self.mutating()), "the image was present: no copy")

    def test_missing_image_is_copied_and_the_digest_verified(self):
        p = self.run_script(self.S, existing="service")
        self.assertNotEqual(p.returncode, 0)   # the stub has no image to describe after the copy: the digest check must refuse
        self.assertTrue(any(l.startswith("M docker buildx imagetools create") for l in self.log()))
        self.assertFalse(any(" run deploy " in l for l in self.mutating()), "never deploy an unverified copy")

    def test_budget_guard_refuses_over_budget_and_unknown(self):
        for env, frag in (({"STUB_PF_MAX": 2}, "connection budget exceeded"), ({"STUB_GW_MAX": 5}, "dual run needs <= 4"),
                          ({"STUB_GW_MAX": ""}, "cannot read the max instances")):
            p = self.run_script(self.S, existing=self.LIVE, **env)
            self.assertNotEqual(p.returncode, 0, env)
            self.assertIn(frag, p.stderr)
            self.assertEqual(self.mutating(), [], "a refused guard changes nothing")
            self.setUp()

    def test_migrate_job_creates_then_executes_only_when_the_budget_passes(self):
        p = self.run_script(self.S, "--migrate-job", existing=self.LIVE)
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 2)[2] for l in self.mutating()]
        self.assertIn("run jobs create spicedb-migrate", m[0])
        self.assertIn("--args migrate,head", m[0])
        self.assertIn("run jobs execute spicedb-migrate", m[1])
        self.setUp()
        p = self.run_script(self.S, "--migrate-job", existing="service,job")
        self.assertIn("run jobs update spicedb-migrate", self.mutating()[0])
        self.setUp()
        p = self.run_script(self.S, "--migrate-job", existing=self.LIVE, STUB_PF_MAX=2)
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(self.mutating(), [])

    def test_candidate_tag_deploys_without_traffic(self):
        p = self.run_script(self.S, existing=self.LIVE, CANDIDATE_TAG="cand1")
        deploy = next(l for l in self.mutating() if " run deploy " in l)
        self.assertIn("--no-traffic --tag cand1", deploy)

    def test_env_drift_that_would_drop_live_settings_aborts(self):
        live = '{"spec":{"template":{"spec":{"containers":[{"env":[{"name":"SOMETHING_ELSE","value":"1"}]}]}}}}'
        p = self.run_script(self.S, existing=self.LIVE, STUB_LIVE_JSON=live)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("would drop live settings", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_a_tag_instead_of_a_digest_is_refused(self):
        p = self.run_script(self.S, "--check", existing=self.LIVE, SPICEDB_IMAGE="x/y:latest")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("pinned by digest", p.stderr)

    def test_the_pin_matches_the_local_live_test_pin(self):
        local = open(os.path.join(ROOT, "scripts/spicedb/run_local_live_tests.sh")).read()
        self.assertIn(conf("SPICEDB_DIGEST"), local)


if __name__ == "__main__":
    unittest.main()
