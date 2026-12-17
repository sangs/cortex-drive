"""Cloud SQL connection budget: registry loader, static check, pre-deploy drift guard, --report.
Spec: documents/architecture/cloud-sql-budget-check-spec-2026-12-17.md (rev 4). Registry: scripts/config/cloud-sql-clients.conf.

  cloud_sql_budget.py static                                      registry-only check (no gcloud): steady, every rollout, every migrate, role limits
  cloud_sql_budget.py check --deploying NAME [--migrate JOB] [--rollback-revision REV]    the guard every deploy script runs (reads gcloud)
  cloud_sql_budget.py report                                      every client as if it were deploying; never blocks (exit 3 = something would abort)
  cloud_sql_budget.py get <instance|connection-name|max NAME|k NAME|budget>

Exit: 0 pass, 1 abort. Needs PROJECT_ID and REGION for check/report. CLOUD_SQL_CLIENTS_CONF overrides the registry (tests).
CSQ_OVERRIDE="<reason >= 15 chars>" turns a budget violation (checks 1 and 2) into a pass, after an audit entry is written with
`gcloud logging write` (the deploy aborts if that write fails). Structural problems are never overridable."""
import argparse
import getpass
import json
import os
import re
import shutil
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gcloud_notfound  # noqa: E402  (the one not-found decision)

DEFAULT_CONF = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config", "cloud-sql-clients.conf")
KINDS = ("service", "scheduled", "manual")
REPORT_UNLIMITED_CEILING = 100          # Cloud Run's default max instances; used ONLY by `report`
MIN_OVERRIDE_REASON = 15
OVERRIDE_LOG = "cortex-csq-override"    # Cloud Logging log name; scripts/alerts.json has the alert on it
MAXSCALE_ANNOTATION = "autoscaling.knative.dev/maxScale"
CLOUDSQL_ANNOTATION = "run.googleapis.com/cloudsql-instances"
OPERATOR_OWNER = "-"


class Abort(Exception):
    """A deploy must stop. overridable=True only for budget violations (checks 1 and 2)."""
    def __init__(self, msg, overridable=False):
        super().__init__(msg)
        self.overridable = overridable


# ----------------------------------------------------------------------------------------------------------------- registry
class Client:
    def __init__(self, kind, name, mx, k, owner, role, k_source, note=""):
        self.kind, self.name, self.max, self.k, self.owner, self.role, self.k_source, self.note = kind, name, mx, k, owner, role, k_source, note

    def __repr__(self):
        return "Client(%s %s max=%d k=%d)" % (self.kind, self.name, self.max, self.k)


class Registry:
    def __init__(self, instance, budget, clients, path):
        self.instance, self.budget, self.clients, self.path = instance, budget, clients, path

    def get(self, name):
        for c in self.clients:
            if c.name == name:
                return c
        raise Abort("ABORTING: no client '%s' in %s" % (name, self.path))

    def of_kind(self, *kinds):
        return [c for c in self.clients if c.kind in kinds]

    def operator_k(self):
        return sum(c.max * c.k for c in self.clients if c.kind == "manual" and c.owner == OPERATOR_OWNER)

    def migrate_jobs(self, service):
        return [c for c in self.clients if c.kind == "manual" and c.owner == service]

    def steady(self):
        return sum(c.max * c.k for c in self.of_kind("service", "scheduled"))


def load_registry(path=None):
    path = path or os.environ.get("CLOUD_SQL_CLIENTS_CONF") or DEFAULT_CONF
    instance, budget, clients, seen = None, None, [], set()
    try:
        lines = open(path, encoding="utf-8").read().splitlines()
    except OSError as e:
        raise Abort("ABORTING: cannot read the Cloud SQL client registry %s: %s" % (path, e))
    for n, raw in enumerate(lines, 1):
        line = raw.split(" #", 1)[0].strip()
        note = raw.split(" #", 1)[1].strip() if " #" in raw else ""
        if not line or line.startswith("#"):
            continue
        f = line.split()
        where = "%s:%d" % (path, n)
        if f[0] == "instance" and len(f) == 2:
            instance = f[1]
        elif f[0] == "budget" and len(f) == 2:
            if not f[1].isdigit():
                raise Abort("ABORTING: %s: 'budget' must be a number" % where)
            budget = int(f[1])
        elif f[0] == "client":
            if len(f) != 8:
                raise Abort("ABORTING: %s: a client row is: client <kind> <name> <max> <k> <owner|-> <role> <k_source>" % where)
            _, kind, name, mx, k, owner, role, ksrc = f
            if kind not in KINDS:
                raise Abort("ABORTING: %s: unknown kind '%s' for %s" % (where, kind, name))
            if name in seen:
                raise Abort("ABORTING: %s: duplicate client %s" % (where, name))
            if not (mx.isdigit() and k.isdigit()):
                raise Abort("ABORTING: %s: max and k of %s must be numbers" % (where, name))
            if kind in ("service", "scheduled") and ksrc == "-":
                raise Abort("ABORTING: %s: %s needs a k_source (where the live K is read)" % (where, name))
            if kind in ("service", "scheduled"):
                _parse_k_source(ksrc, where)
            seen.add(name)
            clients.append(Client(kind, name, int(mx), int(k), owner, role, ksrc, note))
        else:
            raise Abort("ABORTING: %s: unknown row '%s'" % (where, line))
    if instance is None:
        raise Abort("ABORTING: %s needs an 'instance' row." % path)
    if budget is None:
        raise Abort("ABORTING: %s needs a numeric 'budget'." % path)
    by_name = {c.name: c for c in clients}
    for c in clients:
        if c.kind == "manual" and c.owner != OPERATOR_OWNER:
            o = by_name.get(c.owner)
            if o is None or o.kind != "service":
                raise Abort("ABORTING: %s: manual job %s has owner '%s', which is not a service row (decommission removes a service and its migrate job together)." % (path, c.name, c.owner))
        if c.kind != "manual" and c.owner != OPERATOR_OWNER:
            raise Abort("ABORTING: %s: only manual rows have an owner (%s)" % (path, c.name))
    return Registry(instance, budget, clients, path)


def _parse_k_source(src, where=""):
    kind, _, rest = src.partition(":")
    if kind == "env":
        m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*):(\d+)(?:\+(\d+))?", rest)
        if not m:
            raise Abort("ABORTING: %s: bad k_source '%s' (env:<VAR>:<default>[+<fixed>])" % (where, src))
        return ("env", m.group(1), int(m.group(2)), int(m.group(3) or 0))
    if kind == "arg" and re.fullmatch(r"--[A-Za-z0-9-]+", rest):
        return ("arg", [rest])
    if kind == "argsum" and re.fullmatch(r"--[A-Za-z0-9-]+(,--[A-Za-z0-9-]+)+", rest):
        return ("arg", rest.split(","))
    raise Abort("ABORTING: %s: bad k_source '%s'" % (where, src))


# ------------------------------------------------------------------------------------------------ static check and role limits
def static_scenarios(reg):
    """[(label, total)] for every scenario of the registry alone. Operator-session is counted in each."""
    s, op = reg.steady(), reg.operator_k()
    out = [("steady + operator", s + op)]
    for c in reg.of_kind("service"):
        out.append(("rollout %s: %d + %dx%d (new) + %d" % (c.name, s, c.max, c.k, op), s + c.max * c.k + op))
        for j in reg.migrate_jobs(c.name):
            out.append(("migrate %s: %d + %dx%d + %d" % (j.name, s, j.max, j.k, op), s + j.max * j.k + op))
    return out


def role_limits(reg):
    """Per role: 2 x max x k per service (old + new), max x k per job; a migrate can overlap live + candidate so it ADDS (spec rev 4 s.4)."""
    lim = {}
    for c in reg.clients:
        if c.role == "-":
            continue
        lim[c.role] = lim.get(c.role, 0) + c.max * c.k * (2 if c.kind == "service" else 1)
    return lim


def static_check(reg):
    bad = ["%s = %d > budget %d" % (l, t, reg.budget) for l, t in static_scenarios(reg) if t > reg.budget]
    return bad


# ------------------------------------------------------------------------------------------------------------------- gcloud
class Gcloud:
    """Read-only gcloud with memoised reads. Absent = a PROVEN NOT_FOUND (gcloud_notfound); any other failure aborts."""
    def __init__(self, project, region):
        self.project, self.region, self.memo = project, region, {}
        if shutil.which("gcloud") is None:
            raise Abort("ABORTING: 'gcloud' is not installed or not on PATH (the budget guard cannot read the live state).")

    def _run(self, words, parse_json=True):
        key = tuple(words)
        if key in self.memo:
            return self.memo[key]
        p = subprocess.run(["gcloud"] + words, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        if p.returncode == 0:
            try:
                val = json.loads(p.stdout) if parse_json else p.stdout
            except ValueError:
                raise Abort("ABORTING: gcloud %s printed unreadable JSON." % " ".join(words))
        elif gcloud_notfound.is_not_found(["gcloud"] + words, p.stderr, p.returncode):
            val = None
        else:
            sys.stderr.write(p.stderr)
            raise Abort("ABORTING: a read-only gcloud call failed for a reason other than a proven NOT_FOUND (exit %d): gcloud %s" % (p.returncode, " ".join(words)))
        self.memo[key] = val
        return val

    def _scope(self):
        return ["--region", self.region, "--project", self.project, "--format=json"]

    def service(self, name):
        return self._run(["run", "services", "describe", name] + self._scope())

    def revision(self, name):
        v = self._run(["run", "revisions", "describe", name] + self._scope())
        if v is None:
            raise Abort("ABORTING: revision %s is in the traffic list but does not exist." % name)
        return v

    def job(self, name):
        return self._run(["run", "jobs", "describe", name] + self._scope())

    def list_services(self):
        return self._run(["run", "services", "list", "--region", self.region, "--project", self.project, "--format=json"]) or []

    def list_jobs(self):
        return self._run(["run", "jobs", "list", "--region", self.region, "--project", self.project, "--format=json"]) or []

    def audit(self, payload):
        p = subprocess.run(["gcloud", "logging", "write", OVERRIDE_LOG, json.dumps(payload), "--payload-type=json", "--severity=WARNING",
                            "--project", self.project], capture_output=True, text=True, stdin=subprocess.DEVNULL)
        if p.returncode != 0:
            sys.stderr.write(p.stderr)
            raise Abort("ABORTING: the CSQ_OVERRIDE audit entry could not be written (gcloud logging write failed): the override is not applied.")

    def account(self):
        p = subprocess.run(["gcloud", "config", "get-value", "account"], capture_output=True, text=True, stdin=subprocess.DEVNULL)
        return p.stdout.strip() if p.returncode == 0 and p.stdout.strip() else "unknown"


# ------------------------------------------------------------------------------------------------------------------ live reads
def _containers(doc, job=False):
    try:
        cs = doc["spec"]["template"]["spec"]["template"]["spec"]["containers"] if job else doc["spec"]["containers"]
    except (KeyError, TypeError):
        raise Abort("ABORTING: no container spec found in the gcloud output (cannot read the connection count K).")
    if not cs:
        raise Abort("ABORTING: the container list is empty (cannot read the connection count K).")
    return cs


def read_k(client, doc, job=False):
    src = _parse_k_source(client.k_source)
    cs = _containers(doc, job)
    if src[0] == "env":
        _, var, default, fixed = src
        for c in cs:
            for e in c.get("env") or []:
                if e.get("name") == var:
                    if "valueFrom" in e or "value" not in e:
                        raise Abort("ABORTING: %s env %s comes from valueFrom (a secret/reference): K is unreadable." % (client.name, var))
                    if not re.fullmatch(r"\d+", str(e["value"])):
                        raise Abort("ABORTING: %s env %s=%r is not a number: K is unreadable." % (client.name, var, e["value"]))
                    return int(e["value"]) + fixed
        return default + fixed
    total = 0
    for flag in src[1]:
        found = None
        for c in cs:
            for a in c.get("args") or []:
                m = re.fullmatch(re.escape(flag) + r"=(\d+)", str(a))
                if m:
                    found = int(m.group(1))
        if found is None:
            raise Abort("ABORTING: %s has no container arg %s=<n>: K is unreadable." % (client.name, flag))
        total += found
    return total


def read_maxscale(doc):
    """int, or None = UNLIMITED (annotation absent, empty or 0)."""
    v = ((doc.get("metadata") or {}).get("annotations") or {}).get(MAXSCALE_ANNOTATION)
    if v is None or str(v).strip() in ("", "0"):
        return None
    if not re.fullmatch(r"\d+", str(v).strip()):
        raise Abort("ABORTING: revision %s has a non-numeric maxScale %r." % ((doc.get("metadata") or {}).get("name"), v))
    return int(str(v).strip())


class ServiceLive:
    """Live state of a service: every revision with traffic > 0 OR a tag (an unpromoted candidate and a rollback target count)."""
    def __init__(self, name, absent, revs=None, traffic=None):
        self.name, self.absent, self.revs, self.traffic = name, absent, revs or [], traffic or []

    @property
    def unlimited(self):
        return any(r["max"] is None for r in self.revs)

    @property
    def total(self):
        return sum(r["max"] or 0 for r in self.revs)

    @property
    def k(self):
        return max([r["k"] for r in self.revs] or [0])

    @property
    def tags(self):
        return [t for t in (r["tag"] for r in self.revs) if t]


def read_service(gc, client):
    doc = gc.service(client.name)
    if doc is None:
        return ServiceLive(client.name, True)
    traffic = ((doc.get("status") or {}).get("traffic")) or ((doc.get("spec") or {}).get("traffic")) or []
    revs, seen = [], {}
    for e in traffic:
        if not ((e.get("percent") or 0) > 0 or e.get("tag")):
            continue
        rev = e.get("revisionName")
        if not rev and e.get("latestRevision"):
            rev = (doc.get("status") or {}).get("latestReadyRevisionName")
        if not rev:
            raise Abort("ABORTING: a traffic entry of %s names no revision." % client.name)
        if rev in seen:
            if e.get("tag") and not seen[rev]["tag"]:
                seen[rev]["tag"] = e["tag"]
            continue
        rd = gc.revision(rev)
        seen[rev] = {"name": rev, "tag": e.get("tag"), "percent": e.get("percent") or 0, "max": read_maxscale(rd), "k": read_k(client, rd)}
        revs.append(seen[rev])
    return ServiceLive(client.name, False, revs, traffic)


def read_job(gc, client):
    """(absent, k). A job must run one task at a time."""
    doc = gc.job(client.name)
    if doc is None:
        return True, 0
    spec = ((doc.get("spec") or {}).get("template") or {}).get("spec") or {}
    tasks = spec.get("taskCount", 1)
    par = spec.get("parallelism", tasks)
    if tasks != 1 or par != 1:
        raise Abort("ABORTING: job %s has taskCount=%s parallelism=%s; a job must run ONE task at a time (each task opens its own connections). Fix the job." % (client.name, tasks, par))
    return False, read_k(client, doc, job=True)


def _walk_annotations(obj):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k == CLOUDSQL_ANNOTATION and isinstance(v, str):
                yield v
            else:
                yield from _walk_annotations(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from _walk_annotations(v)


def names_instance(doc, conn):
    return any(conn in [p.strip() for p in v.split(",")] for v in _walk_annotations(doc))


# ------------------------------------------------------------------------------------------------------------- the guard
class Guard:
    def __init__(self, reg, gc, project, region):
        self.reg, self.gc, self.project, self.region = reg, gc, project, region
        self.conn = "%s:%s:%s" % (project, region, reg.instance)
        self.lines, self.violations, self.warnings, self.live = [], [], [], {}

    def say(self, s):
        self.lines.append(s)

    def fix_text(self, name, live):
        out = []
        if live.tags:
            out.append("remove the stale tags: gcloud run services update-traffic %s --remove-tags %s --region %s --project %s" % (name, ",".join(live.tags), self.region, self.project))
        out.append("deploy a candidate sized from the registry (CANDIDATE_TAG=<tag> bash scripts/build-deploy-%s.sh, or scripts/deploy-candidate.sh), then: bash scripts/promote.sh %s <tag>" % (name.replace("cortex-", ""), name))
        return "; ".join(out)

    def service_live(self, c):
        if c.name not in self.live:
            self.live[c.name] = read_service(self.gc, c)
        return self.live[c.name]

    # check 1 + the sums for others
    def others(self, d, report=False):
        total = self.reg.operator_k()
        for c in self.reg.of_kind("service", "scheduled"):
            if c.name == d:
                continue
            total += c.max * c.k
            if c.kind == "service":
                lv = self.service_live(c)
                if lv.absent:
                    self.say("  %s: absent (holds 0)" % c.name)
                    continue
                if lv.unlimited:
                    if report:
                        self.say("  %s: UNLIMITED (report ceiling %d) -> %d connections" % (c.name, REPORT_UNLIMITED_CEILING, REPORT_UNLIMITED_CEILING * lv.k))
                        self.warnings.append("%s is unlimited" % c.name)
                        continue
                    raise Abort("ABORTING: %s has a revision with unlimited max instances (counted as unbounded). Fix first (not overridable): %s" % (c.name, self.fix_text(c.name, lv)))
                self.say("  %s: live %d x K %d (registry %d x %d); revisions %s" % (c.name, lv.total, lv.k, c.max, c.k, ",".join("%s=%s%s" % (r["name"], r["max"], "[%s]" % r["tag"] if r["tag"] else "") for r in lv.revs)))
                if lv.total > c.max or lv.k > c.k:
                    self.violations.append("%s live %d x K %d exceeds the registry %d x %d. Fix: %s" % (c.name, lv.total, lv.k, c.max, c.k, self.fix_text(c.name, lv)))
            else:
                absent, k = read_job(self.gc, c)
                self.say("  %s: %s" % (c.name, "absent (holds 0)" if absent else "K %d (registry %d)" % (k, c.k)))
                if not absent and k > c.k:
                    self.violations.append("job %s K %d exceeds the registry %d. Redeploy it (bash scripts/deploy-maintenance-job.sh)." % (c.name, k, c.k))
        return total

    def completeness(self):
        """(c): every service/job naming this instance must be a registry row."""
        known = {c.name for c in self.reg.clients}
        for s in self.gc.list_services():
            name = (s.get("metadata") or {}).get("name")
            if name in known:
                continue
            traffic = ((s.get("status") or {}).get("traffic")) or []
            for e in traffic:
                if not ((e.get("percent") or 0) > 0 or e.get("tag")):
                    continue
                rev = e.get("revisionName") or (s.get("status") or {}).get("latestReadyRevisionName")
                if rev and names_instance(self.gc.revision(rev), self.conn):
                    raise Abort("ABORTING: Cloud Run service %s uses %s but is not in the Cloud SQL client registry %s (not overridable). Add a row." % (name, self.conn, self.reg.path))
        for j in self.gc.list_jobs():
            name = (j.get("metadata") or {}).get("name")
            if name not in known and names_instance(j, self.conn):
                raise Abort("ABORTING: Cloud Run job %s uses %s but is not in the Cloud SQL client registry %s (not overridable). Add a row." % (name, self.conn, self.reg.path))
        self.say("  completeness: every Cloud Run service/job naming %s is a registry row" % self.conn)

    def check_non_client(self, name):
        """A deploy of something that is NOT a Cloud SQL client still runs the completeness check (it may already, or newly, use the instance)."""
        if not name:
            raise Abort("ABORTING: CSQ_DEPLOYING is empty: every caller must name what it deploys.")
        if any(c.name == name for c in self.reg.clients):
            raise Abort("ABORTING: %s is a registered Cloud SQL client: deploy it through the client check, not as a non-client." % name)
        self.say("Cloud SQL budget: deploying %s (not a Cloud SQL client; instance %s)" % (name, self.conn))
        self.completeness()
        self.say("OK: %s is not a client of %s." % (name, self.conn))

    def check(self, deploying, migrate=None, rollback_rev=None, report=False):
        if not deploying:
            raise Abort("ABORTING: CSQ_DEPLOYING is empty: every caller must name the client it deploys (use `report` to see every client).")
        d = self.reg.get(deploying)
        if d.kind == "manual":                       # a migrate job run by name = its owner's migrate scenario
            if d.owner == OPERATOR_OWNER:
                raise Abort("ABORTING: %s is a human session, not something a script deploys." % d.name)
            migrate, d = d.name, self.reg.get(d.owner)
            only_migrate = True
        else:
            only_migrate = False
        self.say("Cloud SQL budget: deploying %s (budget %d, instance %s)" % (d.name, self.reg.budget, self.conn))
        self.completeness()
        others = self.others(d.name, report)
        # check 2: the deploying client may be over its registry (the deploy fixes it)
        if d.kind == "service":
            lv = self.service_live(d)
            old_k, old_total = lv.k, lv.total
            if lv.unlimited:
                old_total = d.max
                self.warnings.append("%s has an unlimited old revision: counted at its registry max %d (actual may be higher)" % (d.name, d.max))
            new_max, new_k = d.max, d.k
            if rollback_rev:
                rd = self.gc.revision(rollback_rev)
                new_max = read_maxscale(rd)
                if new_max is None:
                    raise Abort("ABORTING: rollback target %s has unlimited max instances (not overridable). Deploy a candidate from the registry config and roll back to that." % rollback_rev)
                new_k = read_k(d, rd)
                old_total = sum(r["max"] or 0 for r in lv.revs if r["name"] != rollback_rev)
            if lv.absent:
                old_total = old_k = 0
            if not only_migrate:
                t = others + old_total * old_k + new_max * new_k
                self.say("  rollout %s: others %d + old %d x %d + new %d x %d = %d (budget %d)" % (d.name, others, old_total, old_k, new_max, new_k, t, self.reg.budget))
                if t > self.reg.budget:
                    hint = " Deploy a candidate from the registry config and roll back to that." if rollback_rev else ""
                    self.violations.append("rollout %s = %d > budget %d.%s" % (d.name, t, self.reg.budget, hint))
            if migrate:
                j = self.reg.get(migrate)
                if lv.revs and (len(lv.revs) > 1 or lv.tags):
                    raise Abort("ABORTING: %s has a tagged candidate or more than one live revision (%s): refusing to run %s while it could overlap live + candidate (not overridable). Remove the tag or promote first." % (d.name, ",".join(r["name"] for r in lv.revs), j.name))
                t = others + old_total * old_k + j.max * j.k
                self.say("  migrate %s: others %d + live %d x %d + job %d x %d = %d (budget %d)" % (j.name, others, old_total, old_k, j.max, j.k, t, self.reg.budget))
                if t > self.reg.budget:
                    self.violations.append("migrate %s = %d > budget %d." % (j.name, t, self.reg.budget))
        else:                                        # scheduled job: it runs at its registry concurrency
            t = others + d.max * d.k
            self.say("  after-state with %s: others %d + %d x %d = %d (budget %d)" % (d.name, others, d.max, d.k, t, self.reg.budget))
            if t > self.reg.budget:
                self.violations.append("after-state with %s = %d > budget %d." % (d.name, t, self.reg.budget))
        return self.finish(d.name)

    def finish(self, deploying):
        for w in self.warnings:
            self.say("  WARNING: %s" % w)
        if not self.violations:
            self.say("OK: Cloud SQL budget: every checked scenario <= %d." % self.reg.budget)
            return
        for v in self.violations:
            self.say("  VIOLATION: %s" % v)
        reason = os.environ.get("CSQ_OVERRIDE", "")
        if reason:
            if len(reason.strip()) < MIN_OVERRIDE_REASON:
                raise Abort("ABORTING: CSQ_OVERRIDE needs a reason of at least %d characters." % MIN_OVERRIDE_REASON)
            self.gc.audit({"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": "csq_override", "deploying": deploying,
                           "user": os.environ.get("USER") or getpass.getuser(), "gcloud_account": self.gc.account(),
                           "violations": self.violations, "reason": reason.strip()})
            self.say("OVERRIDE: %d violation(s) overridden and audited (log %s): %s" % (len(self.violations), OVERRIDE_LOG, reason.strip()))
            return
        raise Abort("ABORTING: over the Cloud SQL budget or above the registry, and this deploy does not fix it:\n  - " + "\n  - ".join(self.violations) +
                    "\n  Emergency only: CSQ_OVERRIDE=\"<reason>\" (audited in Cloud Logging).", overridable=True)


# ---------------------------------------------------------------------------------------------------------------- report
def report(reg, gc, project, region):
    """Every service/scheduled client evaluated as if it were deploying; never blocks. Returns the number that would abort."""
    would = 0
    for c in reg.of_kind("service", "scheduled"):
        g = Guard(reg, gc, project, region)
        status = "ok"
        try:
            g.check(c.name, report=True)
        except Abort as e:
            would += 1
            status = "WOULD ABORT: " + str(e).splitlines()[0]
        print("== %s: %s" % (c.name, status))
        for l in g.lines[1:]:
            print(l)
    print("registry steady %d (budget %d)" % (reg.steady(), reg.budget))
    return would


EXIT_NOT_REGISTERED = 3   # `get registered NAME`: 0 registered, 3 not registered, anything else (1: Abort, a crash) is a failure the caller must not read as "not registered"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("static")
    ck = sub.add_parser("check")
    ck.add_argument("--deploying", default="")
    ck.add_argument("--migrate", default=None)
    ck.add_argument("--rollback-revision", default=None)
    ck.add_argument("--non-client", action="store_true", help="the deployed thing is not a Cloud SQL client: completeness check only")
    sub.add_parser("report")
    g = sub.add_parser("get")
    g.add_argument("what", nargs="+")
    a = ap.parse_args(argv)
    try:
        reg = load_registry()
        if a.cmd == "get":
            w = a.what
            if w[0] == "instance":
                print(reg.instance)
            elif w[0] == "budget":
                print(reg.budget)
            elif w[0] in ("max", "k") and len(w) == 2:
                print(getattr(reg.get(w[1]), w[0]))
            elif w[0] == "registered" and len(w) == 2:
                return 0 if any(c.name == w[1] for c in reg.clients) else EXIT_NOT_REGISTERED   # never 1: an unreadable registry (Abort) is 1
            elif w[0] == "connection-name":
                print("%s:%s:%s" % (os.environ["PROJECT_ID"], os.environ["REGION"], reg.instance))
            else:
                raise Abort("ABORTING: get instance|budget|connection-name|max NAME|k NAME")
            return 0
        if a.cmd == "static":
            for l, t in static_scenarios(reg):
                print("  %s = %d" % (l, t))
            bad = static_check(reg)
            if bad:
                raise Abort("ABORTING: the registry itself is over budget: " + "; ".join(bad))
            print("OK: steady %d; every scenario <= %d" % (reg.steady(), reg.budget))
            return 0
        project, region = os.environ.get("PROJECT_ID"), os.environ.get("REGION")
        if not project or not region:
            raise Abort("ABORTING: PROJECT_ID and REGION are required (source scripts/cloud-env.sh).")
        gc = Gcloud(project, region)
        if a.cmd == "report":
            os.environ.pop("CSQ_OVERRIDE", None)   # a report never overrides and never writes an audit entry
            return 3 if report(reg, gc, project, region) else 0
        guard = Guard(reg, gc, project, region)
        try:
            if a.non_client:
                guard.check_non_client(a.deploying)
            else:
                guard.check(a.deploying, a.migrate, a.rollback_revision)
        finally:
            print("\n".join(guard.lines))
        return 0
    except Abort as e:
        sys.stderr.write(str(e) + "\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
