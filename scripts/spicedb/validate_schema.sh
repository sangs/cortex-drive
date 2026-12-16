#!/usr/bin/env bash
# Offline schema + truth-table check (no server, no network, no cloud): `zed validate` over authorization_schema_test.zaml.
# Uses the local `zed` binary if present, else the pinned Docker image; skips with a clear message when neither is available.
# Image: authzed/zed (Apache-2.0). Pin the digest in CI; the default tag is for local use.
set -euo pipefail
cd "$(dirname "$0")"
ZED_IMAGE="${ZED_IMAGE:-authzed/zed:latest}"
if command -v zed >/dev/null 2>&1; then
  zed validate authorization_schema_test.zaml
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  docker run --rm -v "$PWD:/work:ro" -w /work "$ZED_IMAGE" validate authorization_schema_test.zaml
else
  echo "SKIP validate_schema.sh: neither 'zed' nor a running Docker daemon is available (CI must provide one)"; exit 0
fi
