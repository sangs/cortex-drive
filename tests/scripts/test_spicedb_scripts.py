"""P1 scripts (scripts/spicedb/provision.sh, scripts/build-deploy-spicedb.sh) against a STUB gcloud/docker on PATH: no cloud call is made.
The stub logs every call as `R <args>` (read) or `M <args>` (mutating), records stdin of mutating calls, and answers reads from STUB_EXISTING
(comma list: sa,role,secret:<name>,secretiam,db,user,service,invokeriam,job,image) and STUB_GW_MAX / STUB_PF_MAX."""
import os
import re
import shutil
import subprocess
import sys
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
nf() { echo "ERROR: (gcloud) NOT_FOUND: the resource was not found" >&2; exit 1; }
mut=false
case "$tool" in
  docker) mut=true; : > "$STUB_DIR/docker-ran" ;;
  curl) case " $args " in *" -X POST "*|*" -X PUT "*) mut=true ;; esac ;;
  *) case " $args " in *" create "*|*" delete "*|*" add-iam-policy-binding "*|*" remove-iam-policy-binding "*|*" deploy "*|*" update "*|*" execute "*|*" set-password "*) mut=true ;; esac ;;
esac
if [ "$tool" = curl ]; then   # record what travels on descriptors (header file, body file) for the tests; never in the log
  n=$(ls "$STUB_DIR"/stdin-* 2>/dev/null | wc -l | tr -d ' ')
  prev=""; for a in "$@"; do
    case "$prev" in -K) cat "$a" >> "$STUB_DIR/stdin-$n" 2>/dev/null ;; esac
    case "$a" in @*) cat "${a#@}" >> "$STUB_DIR/stdin-$n" 2>/dev/null ;; esac
    prev="$a"
  done
  echo "$(if $mut; then echo M; else echo R; fi) curl $args" >> "$STUB_DIR/log"
  case " $args " in
    *" -X GET "*) if [ -n "${STUB_OP_ERROR:-}" ]; then echo '{"status":"DONE","error":{"errors":[{"code":"boom"}]}}'; else echo "{\"status\":\"${STUB_OP_STATUS:-DONE}\"}"; fi ;;
    *) echo '{"name":"op-1","status":"PENDING"}' ;;
  esac
  exit 0
fi
if [ "$tool" = gcloud ] && [ -n "${STUB_FORBIDDEN:-}" ] && [[ "$args" == *"$STUB_FORBIDDEN"* ]]; then
  echo "R gcloud $args" >> "$STUB_DIR/log"; echo "${STUB_ERRMSG:-ERROR: (gcloud) 403 PERMISSION_DENIED: caller lacks permission}" >&2; exit 1
fi
if $mut; then
  n=$(ls "$STUB_DIR"/stdin-* 2>/dev/null | wc -l | tr -d ' ')
  if [ ! -t 0 ]; then cat > "$STUB_DIR/stdin-$n" 2>/dev/null; fi
  echo "M $tool $args" >> "$STUB_DIR/log"
  if [ -n "${STUB_FAIL:-}" ] && [[ "$args" == *"$STUB_FAIL"* ]]; then echo "stub failure" >&2; exit 1; fi
  exit 0
fi
echo "R $tool $args" >> "$STUB_DIR/log"
case "$args" in
  *"auth print-access-token"*) echo "stub-token-TOKENVALUE" ;;
  *"iam service-accounts describe"*) has sa || nf ;;
  *"projects get-iam-policy"*) has role && echo "roles/cloudsql.client"; true ;;
  *"secrets describe "*) name="${args#*secrets describe }"; name="${name%% *}"; has "secret:$name" || nf ;;
  *"secrets get-iam-policy"*) has secretiam && echo "member"; true ;;
  *"secrets versions access"*) echo "postgresql://spicedb:PWFROMSECRET@/spicedb?host=/cloudsql/x" ;;
  *"sql databases describe"*) has db || nf ;;
  *"sql users list"*) has user && echo "spicedb"; true ;;
  *"run services get-iam-policy"*) has invokeriam && echo "member"; true ;;
  *"run services describe cortex-gateway"*) echo "${STUB_GW_MAX-3}" ;;
  *"run services describe cortex-permify"*) echo "${STUB_PF_MAX-1}" ;;
  *"run services describe cortex-spicedb"*) has service || nf
      case "$args" in *"--format=json"*) j="${STUB_LIVE_JSON:-}"; [ -z "$j" ] && j='{}'; echo "$j" ;; *latestReadyRevisionName*) echo "cortex-spicedb-00001" ;; *maxScale*) echo "${STUB_SPICEDB_MAX-1}" ;; esac ;;
  *"run jobs describe"*) has job || nf ;;
  *"artifacts docker images describe"*) { has image || [ -e "$STUB_DIR/docker-ran" ]; } || nf
      case "$args" in *image_summary.digest*) echo "${STUB_DIGEST:-sha256:9ea6df2d3cca23ed63aa7205639cf6babaaf1dc9a264ffb1f50c6455658fd6ba}" ;; esac ;;
  *) exit 0 ;;
esac
'''


def conf(name):
    m = re.search(r'^%s="?([^"\n#]*)"?' % name, CONF, re.M)
    return m.group(1).strip()


REAL_REGISTRY = os.path.join(ROOT, "scripts", "config", "cloud-sql-clients.conf")
REGISTRY_INSTANCE = re.search(r"^instance (\S+)", open(REAL_REGISTRY).read(), re.M).group(1)


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.bin = os.path.join(self.dir, "bin")
        os.makedirs(self.bin)
        for t in ("gcloud", "docker", "curl"):
            p = os.path.join(self.bin, t)
            open(p, "w").write(STUB)
            os.chmod(p, 0o755)
        # a registry with a bigger tier: the real one (budget 20) is deliberately over budget with the design numbers (tested separately)
        self.registry = os.path.join(self.dir, "clients.conf")
        open(self.registry, "w").write(open(REAL_REGISTRY).read().replace("\nbudget 20\n", "\nbudget 30\n"))
        self.addCleanup(shutil.rmtree, self.dir, True)

    def run_script(self, script, *args, existing="", **env):
        e = {**os.environ, "PATH": self.bin + os.pathsep + os.environ["PATH"], "STUB_DIR": self.dir, "STUB_EXISTING": existing,
             "PROJECT_ID": PROJECT, "REGION": REGION, "REGISTRY": f"{REGION}-docker.pkg.dev/{PROJECT}/cortex-images", "REPO": ROOT,
             "PYTHON": sys.executable, "CLOUD_SQL_CLIENTS_CONF": self.registry, "SPICEDB_SQL_OP_POLL_S": "0", "SPICEDB_DB_LOCKDOWN_DONE": "1"}
        e.update({k: str(v) for k, v in env.items()})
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
        return ",".join(["sa", "role", f"secret:{conf('SPICEDB_PSK_SECRET')}", f"secret:{conf('SPICEDB_URI_SECRET')}", "db", "user", "secretiam", *more])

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
        self.assertEqual({f for f in os.listdir(self.dir) if not f.startswith("stdin-")}, {"bin", "log", "clients.conf"}, "nothing is written to disk but the stub's files")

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
        for frag in ("sql users list", "secrets describe", "sql databases describe", "iam service-accounts describe", "projects get-iam-policy"):
            for mode in ("--dry-run", "--apply"):
                self.setUp()
                p = self.run_script(self.S, mode, STUB_FORBIDDEN=frag)
                self.assertNotEqual(p.returncode, 0, f"{frag} {mode}")
                self.assertIn("PERMISSION_DENIED", p.stderr)
                self.assertIn("reason other than a structured not-found", p.stderr)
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


class DeployTest(Base):
    S = "scripts/build-deploy-spicedb.sh"
    LIVE = "service,image,job"

    def test_check_changes_nothing_and_prints_guards_and_the_formula(self):
        p = self.run_script(self.S, "--check", existing=self.LIVE, SPICEDB_DB_LOCKDOWN_DONE="UNSET")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.mutating(), [])
        for frag in ("Image pinned by digest", "steady = cortex-gateway 3x2 + cortex-permify 1x4 + cortex-spicedb 1x3 + cortex-maintenance 2x2 = 17",
                     "registry steady = cortex-gateway 3x2 + cortex-permify 1x4 + cortex-spicedb 1x3 + cortex-maintenance 2x2 = 17",
                     "after-state = 17  [ok]", "rollout cortex-spicedb: 17 + 3x1 = 20  [ok]", "migrate spicedb-migrate: 17 + 2x1 = 19  [ok]", "No credentials in plain env vars", "--check: all guards passed"):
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

    def budget(self, deploying, **env):
        """Run check_cloud_sql_budget alone against the REAL registry with the stub gcloud (live state from STUB_* variables)."""
        e = {**os.environ, "PATH": self.bin + os.pathsep + os.environ["PATH"], "STUB_DIR": self.dir, "PROJECT_ID": PROJECT, "REGION": REGION,
             "CLOUD_SQL_CLIENTS_CONF": REAL_REGISTRY, "STUB_EXISTING": env.pop("existing", ""), **{k: str(v) for k, v in env.items()}}
        cmd = 'die(){ echo "$*" >&2; exit 1; }; source scripts/lib/gcloud_probe.sh; source scripts/lib/cloud_sql_budget.sh; CSQ_DEPLOYING="$1"; check_cloud_sql_budget'
        return subprocess.run(["bash", "-c", cmd, "x", deploying], capture_output=True, text=True, env=e, cwd=ROOT, stdin=subprocess.DEVNULL, timeout=60)

    def test_the_real_registry_passes_the_spicedb_deploy_and_fails_the_permify_and_gateway_rollouts(self):
        p = self.run_script(self.S, "--check", existing=self.LIVE, CLOUD_SQL_CLIENTS_CONF=REAL_REGISTRY)
        self.assertEqual(p.returncode, 0, p.stderr)
        for frag in ("registry steady = cortex-gateway 3x2 + cortex-permify 1x4 + cortex-spicedb 1x3 + cortex-maintenance 2x2 = 17", "after-state = 17  [ok]",
                     "rollout cortex-spicedb: 17 + 3x1 = 20  [ok]", "rollout cortex-permify: 17 + 4x1 = 21  [over (not this deploy's scenario)]",
                     "rollout cortex-gateway: 17 + 2x3 = 23  [over (not this deploy's scenario)]", "migrate permify-migrate: 17 + 2x1 = 19  [ok]"):
            self.assertIn(frag, p.stdout)
        self.assertIn("Revisit when the gateway reaches 3 instances", open(REAL_REGISTRY).read())
        # a Permify or gateway deploy is refused by its own rollout scenario until the owner decides (maintenance concurrency 1 = option C)
        for who, frag in (("cortex-permify", "rollout cortex-permify: 17 + 4x1 = 21"), ("cortex-gateway", "rollout cortex-gateway: 17 + 2x3 = 23")):
            q = self.budget(who, existing="service", STUB_SPICEDB_MAX=1)
            self.assertNotEqual(q.returncode, 0, who)
            self.assertIn(frag, q.stderr)

    def test_a_one_number_maintenance_change_clears_the_permify_rollout(self):
        open(self.registry, "w").write(open(REAL_REGISTRY).read().replace("cortex-maintenance 2 2", "cortex-maintenance 1 2"))
        e = dict(existing="service", CLOUD_SQL_CLIENTS_CONF=self.registry)
        q = self.budget("cortex-permify", **e)
        self.assertEqual(q.returncode, 0, q.stderr)
        self.assertIn("rollout cortex-permify: 15 + 4x1 = 19  [ok]", q.stdout)

    def test_never_worse_transition_gateway_first_and_permify_first_pass_and_a_raising_deploy_aborts(self):
        live = dict(STUB_GW_MAX=5, STUB_PF_MAX=2)   # today: gateway 5, permify 2, spicedb not deployed
        for who in ("cortex-gateway", "cortex-permify"):
            q = self.budget(who, **live)
            self.assertEqual(q.returncode, 0, (who, q.stderr))
            self.assertIn("WARNING: transition: still over budget until cortex-gateway cortex-permify", q.stderr)
        q = self.budget("cortex-spicedb", **live)
        self.assertNotEqual(q.returncode, 0)
        self.assertIn("does not lower usage", q.stderr)

    def test_an_over_budget_copy_of_the_registry_is_refused(self):
        open(self.registry, "w").write(open(REAL_REGISTRY).read().replace("cortex-gateway     3 2", "cortex-gateway     5 2"))
        p = self.run_script(self.S, "--check", existing=self.LIVE, STUB_GW_MAX=3, CLOUD_SQL_CLIENTS_CONF=self.registry)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("does not lower usage", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_the_gateway_deploy_uses_max_instances_from_the_registry(self):
        t = open(os.path.join(ROOT, "scripts/build-deploy-gateway.sh")).read()
        self.assertIn('--max-instances "$GATEWAY_MAX_INSTANCES"', t)
        out = subprocess.run(["bash", "-c", 'die(){ echo "$*" >&2; exit 1; }; source scripts/lib/cloud_sql_budget.sh; cloud_sql_client_max cortex-gateway'],
                             capture_output=True, text=True, env={**os.environ, "CLOUD_SQL_CLIENTS_CONF": REAL_REGISTRY}, cwd=ROOT, stdin=subprocess.DEVNULL, timeout=60)
        self.assertEqual(out.stdout.strip(), "3", out.stderr)

    def test_an_unreadable_live_max_and_a_tight_budget_abort(self):
        p = self.run_script(self.S, existing=self.LIVE, STUB_GW_MAX="")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("no readable max-instances setting", p.stderr)
        self.assertEqual(self.mutating(), [])
        self.setUp()
        open(self.registry, "w").write(open(REAL_REGISTRY).read().replace("\nbudget 20\n", "\nbudget 18\n"))
        p = self.run_script(self.S, existing=self.LIVE)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("migrate permify-migrate: 17 + 2x1 = 19", p.stderr)
        self.assertEqual(self.mutating(), [])

    def test_max_instances_comes_from_the_registry_assigned_before_the_deploy(self):
        t = open(os.path.join(ROOT, self.S)).read()
        self.assertIn('SPICEDB_MAX_INSTANCES="$(cloud_sql_client_max', t)
        self.assertLess(t.index("SPICEDB_MAX_INSTANCES="), t.index("run_migrate_job()"))
        self.assertNotIn('--max-instances "$(', t)
        self.assertIn('CSQ_DEPLOYING="$SPICEDB_SERVICE"', t)

    def probe(self, msg, cmd="gc_try gcloud thing describe x", path=None):
        e = {**os.environ, "PATH": path or (self.bin + os.pathsep + os.environ["PATH"]), "STUB_DIR": self.dir, "STUB_FORBIDDEN": "thing describe", "STUB_ERRMSG": msg}
        return subprocess.run(["/bin/bash", "-c", 'die(){ echo "$*" >&2; exit 1; }; source scripts/lib/gcloud_probe.sh; ' + cmd + '; echo "rc=$?"'],
                              capture_output=True, text=True, env=e, cwd=ROOT, stdin=subprocess.DEVNULL, timeout=60)

    def test_probe_only_structured_not_found_markers_mean_absent(self):
        for msg in ("ERROR: (gcloud.run.services.describe) Cannot find service [cortex-spicedb]", "ERROR: NOT_FOUND: Unknown service account",
                    "ERROR: HTTPError 404: x", "ERROR: [cortex-spicedb] could not be found"):
            q = self.probe(msg)
            self.assertIn("rc=1", q.stdout, msg)
            self.assertEqual(q.returncode, 0, msg)
        for msg in ("ERROR: something was not found", "ERROR: NOT_FOUND: Project [stub-project] not found", "ERROR: (gcloud) Project not found",
                    "bash: gcloud: command not found", "ERROR: 403 PERMISSION_DENIED"):
            q = self.probe(msg)
            self.assertNotEqual(q.returncode, 0, msg)
            self.assertNotIn("rc=", q.stdout, msg)
            self.assertIn("other than a structured not-found", q.stderr, msg)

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

    def test_the_first_creation_still_migrates_first_even_with_a_candidate_tag(self):
        p = self.run_script(self.S, existing="image", CANDIDATE_TAG="cand1")
        self.assertEqual(p.returncode, 0, p.stderr)
        m = [l.split(" ", 1)[1] for l in self.mutating()]
        self.assertLess(next(i for i, c in enumerate(m) if "run jobs execute spicedb-migrate" in c), next(i for i, c in enumerate(m) if " run deploy " in c))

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
        m = re.search(r"^client\s+\S+\s+%s\s+(\d+)\s+(\d+)\s" % re.escape(name), self.read("scripts/config/cloud-sql-clients.conf"), re.M)
        return int(m.group(1)), int(m.group(2))

    def test_connections_per_instance_match_their_sources(self):
        self.assertEqual(self.client("cortex-gateway")[1], int(re.search(r"DB_POOL_MAX \|\| '(\d+)'", self.read("cortex-gateway/utils/db.js")).group(1)))
        self.assertEqual(self.client("cortex-maintenance")[1], self.client("cortex-gateway")[1], "the job uses the gateway's pool")
        self.assertEqual(self.client("cortex-permify")[1], int(re.search(r"^PERMIFY_DB_MAX_CONNECTIONS=(\d+)", self.read("scripts/build-deploy-permify.sh"), re.M).group(1)))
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
