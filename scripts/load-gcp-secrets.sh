#!/usr/bin/env bash
# Load local-development secrets from GCP Secret Manager into memory: no file on disk.
#
# Which variables: scripts/config/local-gcp-secrets.conf (ENV_VAR_NAME=SECRET_NAME).
# Why: documents/security/accounts-and-credentials-register.md §7.1 (F2). Access follows your gcloud login
# (and its 2-step verification), rotation reaches the laptop on the next start, and every read is in Cloud Audit Logs.
#
# Two ways to use it:
#   source scripts/load-gcp-secrets.sh            # exports into the current shell (used by tests/manage_all.sh)
#   scripts/load-gcp-secrets.sh -- <command> ...  # exports only into <command>'s process, then exits
#
# Values are never printed. On any failure nothing is half-loaded: the function returns 1 and exports nothing,
# so a caller can stop instead of starting services with missing credentials.

_cd_load_gcp_secrets() {
  local repo conf project line env_name secret_name value names="" count=0
  repo="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
  conf="${LOCAL_GCP_SECRETS_CONF:-$repo/scripts/config/local-gcp-secrets.conf}"
  project="${PROJECT_ID:-$(. "$repo/scripts/cloud-env.sh" >/dev/null 2>&1; echo "$PROJECT_ID")}"

  if [ ! -f "$conf" ]; then echo "[secrets] config not found: $conf" >&2; return 1; fi
  if [ -z "$project" ]; then echo "[secrets] PROJECT_ID unknown (scripts/cloud-env.sh)" >&2; return 1; fi
  if ! gcloud auth print-access-token >/dev/null 2>&1; then
    echo "[secrets] gcloud is not signed in. Run: gcloud auth login" >&2; return 1
  fi

  # First fetch everything into an in-memory list; export only if all succeeded.
  local -a pending_names=() pending_values=()
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"; line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [ -z "$line" ] && continue
    env_name="${line%%=*}"; secret_name="${line#*=}"
    if ! value="$(gcloud secrets versions access latest --secret="$secret_name" --project="$project" 2>/dev/null)"; then
      echo "[secrets] could not read secret '$secret_name' (for $env_name). Nothing exported." >&2; return 1
    fi
    if [ -z "$value" ]; then echo "[secrets] secret '$secret_name' is empty. Nothing exported." >&2; return 1; fi
    pending_names+=("$env_name"); pending_values+=("$value")
  done < "$conf"

  local i
  for i in "${!pending_names[@]}"; do
    export "${pending_names[$i]}=${pending_values[$i]}"
    names="$names ${pending_names[$i]}"; count=$((count + 1))
  done
  value=""; pending_values=()
  echo "[secrets] loaded $count from Secret Manager ($project):$names"
}

# Executed (not sourced) with "-- command": load, then replace this process with the command.
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
  if [ "$1" != "--" ] || [ -z "$2" ]; then
    echo "usage: source scripts/load-gcp-secrets.sh  |  scripts/load-gcp-secrets.sh -- <command> [args...]" >&2
    exit 2
  fi
  shift
  _cd_load_gcp_secrets || exit 1
  exec "$@"
else
  _cd_load_gcp_secrets
fi
