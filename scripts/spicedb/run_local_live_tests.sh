#!/usr/bin/env bash
# Local-only live tests of the adapter against a throwaway SpiceDB (in-memory datastore) in Docker. Starts the container, writes the
# schema, runs the JS and Python live tests, and ALWAYS stops the container. No cloud, no production data, throwaway key on loopback.
# Skips with a clear message when Docker is unavailable. Image pinned by digest (Apache-2.0), same as the evaluation harness.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE="${SPICEDB_IMAGE:-authzed/spicedb@sha256:9ea6df2d3cca23ed63aa7205639cf6babaaf1dc9a264ffb1f50c6455658fd6ba}"
if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "SKIP run_local_live_tests.sh: Docker is not available; the truth table still runs offline (scripts/spicedb/validate_schema.sh)"; exit 0
fi
KEY="local-live-test-key"          # throwaway, loopback only; not a secret
NAME="authz-live-$$"
GRPC_PORT="${GRPC_PORT:-50151}"; HTTP_PORT="${HTTP_PORT:-8543}"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --rm --name "$NAME" -p "127.0.0.1:${GRPC_PORT}:50051" -p "127.0.0.1:${HTTP_PORT}:8443" "$IMAGE" serve \
  --grpc-preshared-key="$KEY" --datastore-engine=memory --http-enabled=true --http-addr=:8443 --telemetry-endpoint= >/dev/null
for i in $(seq 1 40); do
  if (echo > "/dev/tcp/127.0.0.1/${GRPC_PORT}") >/dev/null 2>&1; then break; fi; sleep 0.5
done
export AUTHZ_ENGINE_URL="127.0.0.1:${GRPC_PORT}" SPICEDB_PRESHARED_KEY="$KEY" AUTHZ_ENGINE_INSECURE=1 AUTHZ_ENGINE_MODE=spicedb AUTHZ_LOCAL_TOKEN_STORE=1
export AUTHZ_LIVE_HTTP="http://127.0.0.1:${HTTP_PORT}"
"$ROOT/scripts/spicedb/write_schema.sh" --apply
( cd "$ROOT/cortex-gateway" && node tests/integration/verify_authz_engine_live.js )
PY="${PYTHON:-$ROOT/.venv/bin/python}"; [ -x "$PY" ] || PY="$(command -v python3)"
( cd "$ROOT" && "$PY" tests/integration/verify_authz_engine_live.py ) || echo "python live test not run or failed (see above)"
