"""
Runtime inventory: what makes up Cortex-Drive right now, read live from Google Cloud (owner request 2026-12-09).

    source scripts/cloud-env.sh && .venv/bin/python scripts/generate_runtime_inventory.py
        → writes documents/architecture/runtime-inventory.md (docs repo; commit it there)
    ... --check          exit 1 if the live project differs from the committed file (for a deploy-time check)
    ... --use-defaults   without sourcing cloud-env.sh: take PROJECT_ID / REGION from it (values are printed)

PROJECT_ID and REGION must be set, or --use-defaults given; there is no silent fallback (D-46, 2026-12-10).
The project and region used, and where each came from, are always printed.

Read-only: describe/list calls only; never reads secret values (Secret Manager: names and reader counts only).
External services (Neo4j Aura, Upstash Redis, Clerk, …) are not discoverable from GCP; they come from
documents/security/accounts-and-credentials-register.md §2, which stays their single source.
"""
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))
from local_env import CLOUD_ENV, cloud_env_value  # noqa: E402

OUT = os.path.join(ROOT, "documents", "architecture", "runtime-inventory.md")
REQUIRED_SETTINGS = ("PROJECT_ID", "REGION")
USE_DEFAULTS_FLAG = "--use-defaults"
PROJECT = REGION = ""  # set by resolve_settings() before any gcloud call


def resolve_settings(use_defaults: bool) -> dict:
    """PROJECT_ID / REGION from the environment; from scripts/cloud-env.sh only when the caller asked (D-46)."""
    values, sources, missing = {}, {}, []
    for name in REQUIRED_SETTINGS:
        if os.environ.get(name):
            values[name], sources[name] = os.environ[name], "environment"
        elif use_defaults and cloud_env_value(name):
            values[name], sources[name] = cloud_env_value(name), f"built-in default ({os.path.relpath(CLOUD_ENV, ROOT)})"
        else:
            missing.append(name)
    if missing:
        hint = (f"{', '.join(missing)} not found in {CLOUD_ENV}" if use_defaults
                else f"run `source scripts/cloud-env.sh` first, or pass {USE_DEFAULTS_FLAG} to use its built-in values")
        raise SystemExit(f"{', '.join(missing)} not set: {hint}")
    for name in REQUIRED_SETTINGS:
        print(f"using {name}={values[name]}  [{sources[name]}]", file=sys.stderr)
    return values
REGISTER = "documents/security/accounts-and-credentials-register.md"
EVAL_RESOURCES = os.path.join(ROOT, "scripts", "eval_runner_resources.json")   # names shared with scripts/eval-runner-env.sh
NOT_FOUND_MARKERS = ("NOT_FOUND", "Cannot find", "not found", "does not exist", "was not found")


def gc(*args):
    r = subprocess.run(["gcloud", *args, f"--project={PROJECT}", "--format=json"], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"gcloud {' '.join(args[:3])} failed: {r.stderr.strip()[:200]}")
    return json.loads(r.stdout or "[]")


def gc_exists(*args):
    """True/False for a describe call. Only a clear 'not found' means False; any other failure stops the run (fail loudly)."""
    r = subprocess.run(["gcloud", *args, f"--project={PROJECT}", "--format=json"], capture_output=True, text=True)
    if r.returncode == 0:
        return True
    if any(m in r.stderr for m in NOT_FOUND_MARKERS):
        return False
    raise SystemExit(f"gcloud {' '.join(args[:3])} failed: {r.stderr.strip()[:200]}")


def ann(obj, key, default="—"):
    return ((obj.get("metadata") or {}).get("annotations") or {}).get(key, default)


def invokers(name):
    pol = gc("run", "services", "get-iam-policy", name, f"--region={REGION}")
    members = [m for b in (pol.get("bindings") or []) if b.get("role") == "roles/run.invoker" for m in b.get("members", [])]
    short = sorted("**public (allUsers)**" if m == "allUsers" else m.split(":", 1)[-1].split("@")[0] for m in members)
    return ", ".join(short) or "project IAM only"


def services():
    rows = []
    for s in sorted(gc("run", "services", "list", f"--region={REGION}"), key=lambda x: x["metadata"]["name"]):
        t = s["spec"]["template"]
        c = t["spec"]["containers"][0]
        lim = (c.get("resources") or {}).get("limits") or {}
        traffic = ", ".join(f"{x.get('revisionName', 'latest')} {x.get('percent', 0)}%" for x in s["status"].get("traffic", []) if x.get("percent"))
        ingress = ann(s, "run.googleapis.com/ingress")
        rows.append(f"| `{s['metadata']['name']}` | {traffic} | {ann(t, 'autoscaling.knative.dev/minScale', '0')} / "
                    f"{ann(t, 'autoscaling.knative.dev/maxScale')} | {lim.get('cpu', '—')} / {lim.get('memory', '—')} | {ingress} | "
                    f"`{t['spec'].get('serviceAccountName', 'default')}` | {invokers(s['metadata']['name'])} |")
    return ["| Service | Serving | Min / max instances | CPU / memory | Ingress | Runs as | May call it (run.invoker) |",
            "|---|---|---|---|---|---|---|", *rows,
            "", "Ingress `all` with an IAM invoker list is how MCP, Bento and Permify are protected: reachable over the internet, "
            "callable only by the listed service accounts (plus project Owners)."]


def jobs():
    rows = []
    for j in sorted(gc("run", "jobs", "list", f"--region={REGION}"), key=lambda x: x["metadata"]["name"]):
        ts = j["spec"]["template"]["spec"]["template"]["spec"]
        c = ts["containers"][0]
        image = c["image"].split("/")[-1]
        rows.append(f"| `{j['metadata']['name']}` | `{image}` | `{ts.get('serviceAccountName', 'default')}` |")
    return ["| Job | Image | Runs as |", "|---|---|---|", *rows]


def eval_runner():
    """Paid-evaluation runner resources (design eval-runner-job-design-2026-12-14.md). Expected names come from
    scripts/eval_runner_resources.json; each row shows whether it exists in the live project. Idle cost is USD 0 for all."""
    res = json.load(open(EVAL_RESOURCES, encoding="utf-8"))
    sa = lambda n: f"{n}@{PROJECT}.iam.gserviceaccount.com"
    attach = f"cloudresourcemanager.googleapis.com/projects/{PROJECT}"
    rows = [
        ("Service account", res["agent_sa"], "agent identity for evaluation work: viewer roles only, no secrets, no actAs, no build/push; "
         "may start the job only inside an owner approval window",
         gc_exists("iam", "service-accounts", "describe", sa(res["agent_sa"]))),
        ("Service account", res["eval_sa"], "runs the evaluation job; the only reader of the `*_EVAL` secrets",
         gc_exists("iam", "service-accounts", "describe", sa(res["eval_sa"]))),
        ("Custom role", res["job_runner_role"]["id"], f"{', '.join(res['job_runner_role']['permissions'])} (no runWithOverrides); bound per run with a 2 h condition",
         gc_exists("iam", "roles", "describe", res["job_runner_role"]["id"])),
        ("Cloud Run job", res["job"], "one preset per deploy, pinned by digest, no retries, no schedule; results in Cloud Logging only",
         gc_exists("run", "jobs", "describe", res["job"], f"--region={REGION}")),
        ("IAM deny policy", res["deny_policy"]["id"], f"denies {len(res['deny_policy']['denied_permissions'])} permissions (secret access, token minting, actAs, builds, image push, job changes) to the agent identity",
         gc_exists("iam", "policies", "get", res["deny_policy"]["id"], f"--attachment-point={attach}", "--kind=denypolicies")),
    ]
    out = ["| Kind | Name | Purpose | In project | Idle cost |", "|---|---|---|---|---|"]
    out += [f"| {k} | `{n}` | {p} | {'yes' if ok else '**not created yet**'} | $0 |" for k, n, p, ok in rows]
    return out


def schedules():
    rows = []
    for s in sorted(gc("scheduler", "jobs", "list", f"--location={REGION}"), key=lambda x: x["name"]):
        target = (s.get("httpTarget") or {}).get("uri", "")
        tgt = target.split("/jobs/")[-1].replace(":run", "") if "/jobs/" in target else target
        rows.append(f"| `{s['name'].split('/')[-1]}` | `{s.get('schedule')}` {s.get('timeZone', '')} | {s.get('state')} | job `{tgt}` |")
    return ["| Scheduler entry | Schedule | State | Runs |", "|---|---|---|---|", *rows]


def sql():
    rows = []
    for i in gc("sql", "instances", "list"):
        st = i.get("settings", {})
        rows.append(f"| `{i['name']}` | {i.get('databaseVersion')} | {st.get('tier')} | {i.get('state')} | "
                    f"{st.get('activationPolicy')} | {st.get('dataDiskSizeGb', '—')} GB |")
    return ["| Instance | Engine | Tier | State | Activation | Disk |", "|---|---|---|---|---|---|", *rows]


def cleanup_state(repo: dict) -> str:
    """Cleanup policy as set on the repository: none, dry run (reports only, deletes nothing) or enforced."""
    policies = sorted((repo.get("cleanupPolicies") or {}).keys())
    if not policies:
        return "**none**"
    mode = "**dry run** (nothing deleted)" if repo.get("cleanupPolicyDryRun") else "enforced"
    return f"{mode}: {', '.join(f'`{p}`' for p in policies)}"


def registries():
    # Neither gcloud call has every field: `repositories list` has sizeBytes but omits cleanupPolicies (reading the
    # policy from it showed "no" for a repository that has one); `describe` has cleanupPolicies but no sizeBytes.
    # So each repository is read with both, describe's fields winning.
    rows = []
    for listed in gc("artifacts", "repositories", "list", f"--location={REGION}"):
        name = listed["name"].split("/")[-1]
        r = {**listed, **gc("artifacts", "repositories", "describe", name, f"--location={REGION}")}
        size = int(r.get("sizeBytes", 0) or 0) / 1e9
        rows.append(f"| `{name}` | {r.get('format')} | {size:.1f} GB | {cleanup_state(r)} |")
    return ["| Repository | Format | Size | Cleanup policy |", "|---|---|---|---|", *rows]


def secrets():
    names = sorted(s["name"].split("/")[-1] for s in gc("secrets", "list"))
    return [f"{len(names)} secrets (names only; readers, rotation and procedures: `{REGISTER}` §3–§4):", "",
            ", ".join(f"`{n}`" for n in names)]


def render():
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    parts = [
        "# Runtime inventory — what makes up Cortex-Drive",
        "",
        f"**Generated** {now} from the live project `{PROJECT}` ({REGION}) by `scripts/generate_runtime_inventory.py`. "
        "Do not edit by hand: re-run the script (after every deploy or infrastructure change) and commit.",
        "",
        "## 1. Google Cloud",
        "", "### Cloud Run services", "", *services(),
        "", "### Cloud Run jobs", "", *jobs(),
        "", "### Evaluation runner (identities, role, job, deny policy)", "", *eval_runner(),
        "", "### Cloud Scheduler", "", *schedules(),
        "", "### Cloud SQL", "", *sql(),
        "", "Instance name is historical: it holds Permify's database and the gateway's tables (`cortexdrive_app`), "
        "not OpenFGA (decommissioned 2026-10-21). Stopping it stops the app.",
        "", "### Artifact Registry", "", *registries(),
        "", "### Secret Manager", "", *secrets(),
        "",
        "## 2. Outside Google Cloud",
        "",
        f"Not discoverable from GCP. Accounts, what each is used for, credentials and how to rotate/revoke: "
        f"`{REGISTER}` §2 (single source). Runtime dependencies today: **Neo4j Aura** (graph database), **Upstash Redis** "
        "(query and permission caches), **Clerk** (sign-in, organizations), **OpenAI** (extraction, embeddings, chat), "
        "**Anthropic** (document visual descriptions, Workload Identity Federation), **Resend** (invite emails), "
        "**TypeSafe Jev** (System One routing, D-59: delexicalised question only; prepaid, daily token budget 5M ≈ USD 0.21/day "
        "max, ~USD 0.03 per 1k questions; key `TYPESAFE_API_KEY`). "
        "Vercel is not used: the UI runs on Cloud Run (`cortex-ui`).",
        "",
        "## 3. Related",
        "",
        "- Architecture model and flows: `architecture/icepanel-diagrams.md`, `architecture/icepanel/landscape-2026-09-21.yaml`",
        "- Costs: `/finops` (finops-admin views); cost controls: `architecture/scale-to-zero-and-s2-104-design-2026-12-08.md`",
        "- Local ports and start commands: `CLAUDE.md` Service Map",
        "",
    ]
    return "\n".join(parts)


def body(text):
    return "\n".join(l for l in text.splitlines() if not l.startswith("**Generated**"))


if __name__ == "__main__":
    _settings = resolve_settings(USE_DEFAULTS_FLAG in sys.argv)
    PROJECT, REGION = _settings["PROJECT_ID"], _settings["REGION"]
    text = render()
    if "--check" in sys.argv:
        old = open(OUT, encoding="utf-8").read() if os.path.exists(OUT) else ""
        same = body(old) == body(text)
        print("runtime inventory: up to date" if same else "runtime inventory: DIFFERS from the live project; re-run and commit")
        sys.exit(0 if same else 1)
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(text)
    print(f"wrote {OUT}")
