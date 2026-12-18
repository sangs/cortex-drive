"""A stub `gcloud`/`docker`/`curl` on PATH plus a live-state builder, shared by the script tests (no cloud call is ever made).
The stub logs every call as `R <tool> <args>` (read) or `M <tool> <args>` (mutating) into $STUB_DIR/log and answers reads from
STUB_EXISTING (comma list: sa,role,secret:<name>,secretiam,db,user,service,invokeriam,job,image) and from JSON files in $STUB_DIR/live:
  live/services/<name>.json   `run services describe`          live/revisions/<rev>.json   `run revisions describe`
  live/jobs/<name>.json       `run jobs describe`               live/services.json / jobs.json   the `list` outputs (default [])
Absent resources answer with the REAL gcloud NOT_FOUND text (tests/scripts/fixtures_gcloud_notfound.txt)."""
import json
import os
import re

STUB = r'''#!/bin/bash
tool="$(basename "$0")"
args="$*"
case "$tool" in   # local tools the P1 scripts call: the lockdown proof (node check_lockdown.js), the proxy probe and start
  lsof) echo "R $tool $args" >> "$STUB_DIR/log"; [ -n "${STUB_PORT_BUSY:-}" ] && exit 0; exit 1 ;;   # exit 0 = something listens
  cloud-sql-proxy) echo "R $tool $args" >> "$STUB_DIR/log"; exit 0 ;;
  node) echo "R node $args" >> "$STUB_DIR/log"
        if [[ "$args" == *check_lockdown* ]]; then
          [ -n "${STUB_LOCKDOWN_FAIL:-}" ] && { echo "LOCKDOWN FINDING: other_db: the role holds privileges on 3 table(s)" >&2; exit 1; }
          cat > "$STUB_DIR/lockdown-stdin"   # the password arrives on stdin, never in the environment
          env | grep -c "^SPICEDB_URI=" > "$STUB_DIR/lockdown-env-count" || true
        fi
        exit 0 ;;
esac
ex=",${STUB_EXISTING:-},"
has() { [[ "$ex" == *",$1,"* ]]; }
live="$STUB_DIR/live"
mut=false
case "$tool" in
  docker) mut=true; : > "$STUB_DIR/docker-ran" ;;
  curl) case " $args " in *" -X POST "*|*" -X PUT "*) mut=true ;; esac; case " $args " in *ReadSchema*) mut=false ;; esac ;;   # the exit-check RPC is a read
  *) case " $args " in *" create "*|*" delete "*|*" add-iam-policy-binding "*|*" remove-iam-policy-binding "*|*" deploy "*|*" update "*|*" execute "*|*" set-password "*|*" write "*|*" update-traffic "*) mut=true ;; esac ;;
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
    *ReadSchema*)   # P1 exit checks: the answer depends on WHO calls (the token names the impersonated account) and on the key, both read from the descriptors
      c="$(tr -d '\0' < "$STUB_DIR/stdin-$n" 2>/dev/null)"
      case "$c" in
        *idtoken-for-cortex-spicedb-probe-denied*) case "${STUB_UNLISTED_HTTP:-grpc403}" in grpc403) printf 'HTTP/2 200\r\ngrpc-status: 7\r\ngrpc-message: %%0A<title>403 Forbidden</title>\r\n\r\n' ;; *) printf 'HTTP/2 %b\r\n\r\n' "${STUB_UNLISTED_HTTP}" ;; esac ;;
        *exit-check-wrong-*) printf 'HTTP/2 200\r\ngrpc-status: %s\r\ngrpc-message: %s\r\n\r\n' "${STUB_WRONG_PSK_GRPC:-7}" "${STUB_WRONG_PSK_MSG:-invalid preshared key: invalid token}" ;;
        *) printf 'HTTP/2 200\r\ngrpc-status: %s\r\n\r\n' "${STUB_GRPC_STATUS:-5}" ;;
      esac ;;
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
  case "$args" in *"run jobs execute"*"--format"*) echo "stub-exec-1" ;; esac   # `jobs execute --wait --format value(metadata.name)` prints the execution name
  if [ -n "${STUB_FAIL:-}" ] && [[ "$args" == *"$STUB_FAIL"* ]]; then echo "stub failure" >&2; exit 1; fi
  exit 0
fi
echo "R $tool $args" >> "$STUB_DIR/log"
# the REAL gcloud not-found messages (fixtures_gcloud_notfound.txt)
nf_secret() { echo "ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789/secrets/$1] not found. This command is authenticated as a@b.c which is the active account specified by the [core/account] property." >&2; exit 1; }
nf_service() { echo "ERROR: (gcloud.run.services.describe) Cannot find service [$1]" >&2; exit 1; }
nf_job() { echo "ERROR: (gcloud.run.jobs.describe) Cannot find job [$1]." >&2; exit 1; }
word_after() { local a="$1" w="$2"; a="${a#*$w }"; echo "${a%% *}"; }
case "$args" in
  *"auth print-access-token"*) echo "stub-token-TOKENVALUE" ;;
  *"config get-value account"*) echo "owner@example.com" ;;
  *"iam service-accounts list"*) has sa && echo "sa@x" ; true ;;
  *"projects get-iam-policy"*) if has role; then
        if [ -n "${STUB_ROLE_UNCONDITIONAL:-}" ]; then echo "roles/cloudsql.client"
        else printf 'roles/cloudsql.client\tresource.type == "sqladmin.googleapis.com/Instance" && resource.name == "projects/stub-project/instances/cortex-openfga-db"\n'; fi
      fi; true ;;
  *"secrets describe "*) name="$(word_after "$args" "secrets describe")"; has "secret:$name" || nf_secret "$name" ;;
  *"secrets get-iam-policy"*) has secretiam && echo "member"; true ;;
  *"auth print-identity-token"*) [ -n "${STUB_TOKEN_FAIL:-}" ] && { echo "ERROR: (gcloud.auth.print-identity-token) Failed to impersonate" >&2; exit 1; }
      sa="$(word_after "$args" "--impersonate-service-account")"; id="${sa%%@*}"
      case "$id" in *probe*) ;; *) [[ ",${STUB_CAN_IMPERSONATE:-}," == *",$id,"* ]] || { echo "${STUB_IMPERSONATE_ERRMSG:-ERROR: (gcloud.auth.print-identity-token) PERMISSION_DENIED: iam.serviceAccounts.getOpenIdToken denied}" >&2; exit 1; } ;; esac
      echo "idtoken-for-${id}" ;;
  *"secrets versions access"*"preshared"*) echo "PSKFROMSECRET" ;;
  *"secrets versions access"*) echo "postgresql://spicedb:PWFROMSECRET@/spicedb?host=/cloudsql/x" ;;
  *"sql databases list"*) has db && echo "spicedb"; true ;;
  *"sql users list"*) has user && echo "spicedb"; true ;;
  *"run services get-iam-policy"*) has invokeriam && echo "member"; true ;;
  *"run services list"*) cat "$live/services.json" 2>/dev/null || echo '[]' ;;
  *"run jobs list"*) cat "$live/jobs.json" 2>/dev/null || echo '[]' ;;
  *"run services describe"*"status.url"*) has service && echo "https://cortex-spicedb-stub.a.run.app" || nf_service "$(word_after "$args" "run services describe")" ;;
  *"run services describe"*) name="$(word_after "$args" "run services describe")"
      if [ "$name" = cortex-spicedb ] && [ -n "${STUB_LIVE_JSON:-}" ] && has service; then echo "$STUB_LIVE_JSON"; exit 0; fi
      [ -f "$live/services/$name.json" ] && cat "$live/services/$name.json" || nf_service "$name" ;;
  *"run revisions describe"*) name="$(word_after "$args" "run revisions describe")"
      [ -f "$live/revisions/$name.json" ] && cat "$live/revisions/$name.json" || { echo "ERROR: (gcloud.run.revisions.describe) Cannot find revision [$name]" >&2; exit 1; } ;;
  *"run jobs describe"*) name="$(word_after "$args" "run jobs describe")"
      if [ "$name" = spicedb-migrate ] && has job; then echo '{}'; exit 0; fi
      [ -f "$live/jobs/$name.json" ] && cat "$live/jobs/$name.json" || nf_job "$name" ;;
  *"artifacts docker images describe"*) { has image || [ -e "$STUB_DIR/docker-ran" ]; } || { echo "ERROR: (gcloud.artifacts.docker.images.describe) Image not found." >&2; echo >&2; echo "A valid container image can be referenced by tag or digest" >&2; exit 1; }
      case "$args" in *image_summary.digest*) echo "${STUB_DIGEST:-sha256:9ea6df2d3cca23ed63aa7205639cf6babaaf1dc9a264ffb1f50c6455658fd6ba}" ;; esac ;;
  *) exit 0 ;;
esac
'''


def install(bin_dir):
    os.makedirs(bin_dir, exist_ok=True)
    for t in ("gcloud", "docker", "curl", "node", "lsof", "cloud-sql-proxy"):
        p = os.path.join(bin_dir, t)
        with open(p, "w") as f:
            f.write(STUB)
        os.chmod(p, 0o755)


def _w(path, doc):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(doc, f)


def k_container(k_source, k, image="x"):
    """A container whose env/args make `read_k` return exactly k for this registry k_source."""
    kind, _, rest = k_source.partition(":")
    c = {"image": image, "env": [], "args": []}
    if kind == "env":
        m = re.fullmatch(r"([A-Za-z_]\w*):(\d+)(?:\+(\d+))?", rest)
        c["env"].append({"name": m.group(1), "value": str(k - int(m.group(3) or 0))})
    elif kind == "arg":
        c["args"].append("serve")
        c["args"].append("%s=%d" % (rest, k))
    else:
        flags = rest.split(",")
        vals = [k - (len(flags) - 1)] + [1] * (len(flags) - 1)
        c["args"] = ["serve"] + ["%s=%d" % (f, v) for f, v in zip(flags, vals)]
    return c


class Live:
    """Writes the live state the stub serves. Registry rows are read from the same registry the code under test uses."""

    def __init__(self, dir_, registry):
        self.root = os.path.join(dir_, "live")
        self.reg = registry

    def _p(self, *a):
        return os.path.join(self.root, *a)

    def revision(self, name, max_=2, k=None, client=None, containers=None, annotations=None):
        ann = {"autoscaling.knative.dev/maxScale": str(max_)} if max_ is not None else {}
        ann.update(annotations or {})
        if containers is None:
            c = self.reg.get(client)
            containers = [k_container(c.k_source, c.k if k is None else k)]
        _w(self._p("revisions", name + ".json"), {"metadata": {"name": name, "annotations": ann}, "spec": {"containers": containers}})

    def service(self, client, revs, k=None):
        """revs: list of (revision, percent, tag, maxScale); the revisions' own JSON is written too."""
        traffic = []
        for rev, pct, tag, mx in revs:
            self.revision(rev, mx, k=k, client=client)
            e = {"revisionName": rev}
            if pct:
                e["percent"] = pct
            if tag:
                e["tag"] = tag
            traffic.append(e)
        _w(self._p("services", client + ".json"),
           {"metadata": {"name": client}, "spec": {"traffic": traffic},
            "status": {"traffic": traffic, "latestReadyRevisionName": revs[-1][0]}})
        self._index("services", client)

    def job(self, client, k=None, task_count=1, parallelism=None, annotations=None):
        c = self.reg.get(client)
        spec = {"taskCount": task_count}
        if parallelism is not None:
            spec["parallelism"] = parallelism
        spec["template"] = {"spec": {"containers": [k_container(c.k_source, c.k if k is None else k)]}}
        doc = {"metadata": {"name": client}, "spec": {"template": {"spec": spec, "metadata": {"annotations": annotations or {}}}}}
        _w(self._p("jobs", client + ".json"), doc)
        self._index("jobs", client)

    def raw_service(self, name, doc):
        _w(self._p("services", name + ".json"), doc)
        self._index("services", name)

    def raw_job(self, name, doc):
        _w(self._p("jobs", name + ".json"), doc)
        self._index("jobs", name)

    def _index(self, kind, name):
        idx = self._p(kind + ".json")
        cur = json.load(open(idx)) if os.path.exists(idx) else []
        docs = json.load(open(self._p(kind, name + ".json")))
        cur = [d for d in cur if (d.get("metadata") or {}).get("name") != name] + [docs]
        _w(idx, cur)

    def remove(self, kind, name):
        for p in (self._p(kind, name + ".json"),):
            if os.path.exists(p):
                os.remove(p)
        idx = self._p(kind + ".json")
        if os.path.exists(idx):
            _w(idx, [d for d in json.load(open(idx)) if (d.get("metadata") or {}).get("name") != name])

    def target(self, spicedb=True):
        """The registry-conformant live state (gateway 2, permify 1, maintenance job, optionally spicedb 1)."""
        self.service("cortex-gateway", [("gw-1", 100, None, 2)])
        self.service("cortex-permify", [("pf-1", 100, None, 1)])
        self.job("cortex-maintenance")
        if spicedb:
            self.service("cortex-spicedb", [("sp-1", 100, None, 1)])
