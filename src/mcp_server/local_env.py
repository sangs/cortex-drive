"""
The one environment loader for every Python entry point (decision D-37, 2026-12-04).

`load_dotenv` here is a drop-in for `dotenv.load_dotenv` (same arguments, same .env search, same override rules), plus
one local-only step: production credentials listed in `scripts/config/local-gcp-secrets.conf` that are still missing
from the environment are read from GCP Secret Manager with the developer's own `gcloud` login, into memory only.
The shell launcher `scripts/load-gcp-secrets.sh` reads the same list ("one list, two readers").

- Cloud Run (K_SERVICE / CLOUD_RUN_JOB set): the Secret Manager step never runs; Cloud Run mounts secrets itself.
- Values already in the environment (from `.env`, the shell launcher, or the caller) are never replaced.
- All or nothing: if any listed secret can't be read, none are set, and one warning names them. Nothing raises here;
  a script that needs a missing value fails where it reads it, as it did before.
- Values are never logged. `CORTEX_LOCAL_SECRETS=off` skips the step (e.g. offline work).

Why: documents/security/accounts-and-credentials-register.md §7.1 (F2). Contract: no other file imports
`load_dotenv` from `dotenv` (tests/mcp_server/test_local_env.py).
"""
import inspect
import logging
import os
import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv as _dotenv_load_dotenv

_log = logging.getLogger(__name__)

# In the repo this file is src/mcp_server/local_env.py (repo root = 2 levels up). In a container it is /app/local_env.py,
# which has no 2nd parent: parents[2] raised IndexError and MCP/Bento exited at import (S2-104 candidate, 2026-12-09).
# The paths below are only read locally (files missing on Cloud Run are skipped), so any existing folder will do.
_PARENTS = Path(__file__).resolve().parents
REPO_ROOT = _PARENTS[2] if len(_PARENTS) > 2 else _PARENTS[-1]
SECRETS_CONF = REPO_ROOT / "scripts" / "config" / "local-gcp-secrets.conf"
CLOUD_ENV = REPO_ROOT / "scripts" / "cloud-env.sh"
GCLOUD_TIMEOUT_S = 30
DISABLE_ENV = "CORTEX_LOCAL_SECRETS"

_filled = False


def on_cloud_run() -> bool:
    """Cloud Run sets K_SERVICE on every service revision and CLOUD_RUN_JOB on every job execution."""
    return bool(os.environ.get("K_SERVICE") or os.environ.get("CLOUD_RUN_JOB"))


def conf_entries(conf: Path = SECRETS_CONF) -> list:
    """[(ENV_VAR_NAME, SECRET_NAME)] from the config file; comments and blank lines ignored."""
    if not conf.is_file():
        return []
    entries = []
    for raw in conf.read_text().splitlines():
        line = "".join(raw.split("#", 1)[0].split())
        if "=" in line:
            env_name, secret_name = line.split("=", 1)
            if env_name and secret_name:
                entries.append((env_name, secret_name))
    return entries


def cloud_env_value(name: str) -> str:
    """The literal value of the one `export NAME="..."` line in scripts/cloud-env.sh, or "" if absent.

    cloud-env.sh is the single source of the project's built-in cloud settings (PROJECT_ID, REGION, ...); Python
    readers take them from here rather than repeating them in code.
    """
    if CLOUD_ENV.is_file():
        m = re.search(rf'^export {re.escape(name)}="([^"$]+)"', CLOUD_ENV.read_text(), re.MULTILINE)
        if m:
            return m.group(1)
    return ""


def project_id() -> str:
    """PROJECT_ID from the environment, else the one `export PROJECT_ID="..."` line in scripts/cloud-env.sh."""
    return os.environ.get("PROJECT_ID") or cloud_env_value("PROJECT_ID")


def _fetch(secret_name: str, project: str) -> Optional[str]:
    try:
        r = subprocess.run(
            ["gcloud", "secrets", "versions", "access", "latest", f"--secret={secret_name}", f"--project={project}"],
            capture_output=True, text=True, timeout=GCLOUD_TIMEOUT_S)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout if r.returncode == 0 and r.stdout else None


def fill_from_secret_manager(conf: Path = SECRETS_CONF) -> list:
    """Set the listed variables that are missing, from Secret Manager. Returns the names set ([] if none)."""
    if on_cloud_run() or os.environ.get(DISABLE_ENV, "").lower() == "off":
        return []
    missing = [(e, s) for e, s in conf_entries(conf) if not os.environ.get(e)]
    if not missing:
        return []
    project = project_id()
    if not project:
        _log.warning("[local_env] PROJECT_ID unknown; not loading %s", ", ".join(e for e, _ in missing))
        return []
    with ThreadPoolExecutor(max_workers=len(missing)) as pool:
        values = list(pool.map(lambda pair: _fetch(pair[1], project), missing))
    failed = [e for (e, _), v in zip(missing, values) if v is None]
    if failed:
        _log.warning("[local_env] could not read %s from Secret Manager (is gcloud signed in?); none loaded",
                     ", ".join(failed))
        return []
    for (env_name, _), value in zip(missing, values):
        os.environ[env_name] = value
    return [e for e, _ in missing]


def _find_dotenv_from(start: Path, filename: str = ".env") -> str:
    """Same search as python-dotenv's find_dotenv: the nearest `filename` in `start` or a parent folder."""
    for folder in [start, *start.parents]:
        candidate = folder / filename
        if candidate.is_file():
            return str(candidate)
    return ""


def use_certifi_roots() -> Optional[str]:
    """Local only: verify TLS against certifi's root list instead of macOS /etc/ssl/cert.pem, which lacks the
    "SSL.com TLS RSA Root CA 2022" root that Neo4j Aura's certificate chains to (2026-12-09,
    documents/troubleshooting/neo4j-local-tls-ssl-com-root-2026-12-09.md). Verification stays fully on; an explicit
    SSL_CERT_FILE is respected. Never on Cloud Run (the container's Linux CA bundle is used there)."""
    if on_cloud_run() or os.environ.get("SSL_CERT_FILE"):
        return None
    try:
        import certifi
    except ImportError:
        _log.warning("[local_env] certifi not installed; TLS uses the system root list")
        return None
    os.environ["SSL_CERT_FILE"] = certifi.where()
    return os.environ["SSL_CERT_FILE"]


def load_dotenv(dotenv_path=None, stream=None, verbose: bool = False, override: bool = False,
                interpolate: bool = True, encoding: Optional[str] = "utf-8") -> bool:
    """dotenv.load_dotenv, then (once per process, locally) the Secret Manager step. Returns dotenv's result."""
    global _filled
    if dotenv_path is None and stream is None:
        # python-dotenv searches upward from the calling file; keep that start point (not this module's folder).
        caller = inspect.stack()[1].filename
        start = Path(caller).resolve().parent if caller and not caller.startswith("<") else Path.cwd()
        dotenv_path = _find_dotenv_from(start)
    # "" (nothing found) is passed through as-is: dotenv then loads nothing, exactly as when its own search finds
    # nothing. Passing None instead would make dotenv search again, from this module's folder.
    result = _dotenv_load_dotenv(dotenv_path=dotenv_path, stream=stream, verbose=verbose,
                                 override=override, interpolate=interpolate, encoding=encoding)
    if not _filled:
        _filled = True
        use_certifi_roots()
        loaded = fill_from_secret_manager()
        if loaded:
            _log.info("[local_env] loaded from Secret Manager: %s", ", ".join(loaded))
    return result
