#!/usr/bin/env bash
# Write scripts/spicedb/authorization_schema.zed to a SpiceDB. DRY RUN is the default: it prints a diff against the live schema and
# changes nothing. --apply writes. Rollback = write the previous Git version (SpiceDB's WriteSchema itself refuses to remove a
# relation or subject type that still has tuples). Credentials only from the environment (a secret-manager value), never in the script:
#   AUTHZ_ENGINE_URL=host:port  SPICEDB_PRESHARED_KEY=...  [AUTHZ_ENGINE_INSECURE=1 for a local plaintext server]
# Uses the local `zed` binary, else the pinned Docker image (host networking is not assumed: use host.docker.internal locally).
set -euo pipefail
cd "$(dirname "$0")"
APPLY=0
for a in "$@"; do case "$a" in --apply) APPLY=1;; --dry-run) APPLY=0;; *) echo "usage: $0 [--dry-run|--apply]" >&2; exit 2;; esac; done
: "${AUTHZ_ENGINE_URL:?AUTHZ_ENGINE_URL is not set}"
: "${SPICEDB_PRESHARED_KEY:?SPICEDB_PRESHARED_KEY is not set (read it from the secret manager; never hard-code it)}"
ZED_IMAGE="${ZED_IMAGE:-authzed/zed@sha256:075810514ce2b5b494240b8015dd1ee686b47c00e238a5925eaf5f5fe3c8d02e}"   # pinned by digest (Apache-2.0); bump deliberately
FLAGS=(--endpoint "$AUTHZ_ENGINE_URL" --token "$SPICEDB_PRESHARED_KEY")
[ "${AUTHZ_ENGINE_INSECURE:-0}" = "1" ] && FLAGS+=(--insecure)
zed_run() {
  if command -v zed >/dev/null 2>&1; then zed "$@" "${FLAGS[@]}"
  else  # inside Docker, the host's loopback is host.docker.internal
    local f=("${FLAGS[@]}"); f[1]="${f[1]/#127.0.0.1/host.docker.internal}"
    docker run --rm -v "$PWD:/work" -w /work "$ZED_IMAGE" "$@" "${f[@]}"
  fi
}
# the truth table must pass before anything is written
./validate_schema.sh
LIVE="$(mktemp)"; trap 'rm -f "$LIVE"' EXIT
ERR="$(mktemp)"; trap 'rm -f "$LIVE" "$ERR"' EXIT
if ! zed_run schema read > "$LIVE" 2> "$ERR"; then
  # Only "no schema yet" (an empty store) is acceptable; any other failure (auth, network, wrong endpoint) must stop the run,
  # or a diff against an empty file would hide a real problem and --apply could overwrite a live schema blindly.
  if grep -qi "no schema has been defined" "$ERR"; then : > "$LIVE"; else echo "ABORT: could not read the live schema:" >&2; cat "$ERR" >&2; exit 1; fi
fi
echo "--- diff (live -> Git) ---"
diff -u "$LIVE" authorization_schema.zed || true
if [ "$APPLY" = 1 ]; then
  zed_run schema write authorization_schema.zed
  echo "schema written"
else
  echo "dry run: nothing written (pass --apply)"
fi
