#!/bin/bash
# Build and deploy cortex-mcp (SSE server) to Cloud Run.
: "${MCP_MIN_INSTANCES:?source scripts/cloud-env.sh first}"
: "${PERMIFY_MAX_DEPTH:?source scripts/cloud-env.sh first (PERMIFY_MAX_DEPTH from schema_guard.PERMIFY_LOOKUP_DEPTH)}"
# Usage: source scripts/cloud-env.sh && bash scripts/build-deploy-mcp.sh
set -euo pipefail

if [ -z "${REGISTRY:-}" ] || [ -z "${REPO:-}" ]; then
    echo "ERROR: REGISTRY and REPO are not set."
    echo "  Run: source scripts/cloud-env.sh  (from project root)"
    exit 1
fi
source "${REPO}/scripts/check-ontology.sh"   # ontology gate (D-22/D-23 P1)

source "${REPO}/scripts/lib/cloud-run-jobs.sh"
require_candidate_when_followed cortex-mcp   # D-90: no direct traffic deploy while jobs follow this service

echo "=== cortex-mcp: build + deploy ==="

# Build directly from src/mcp_server — Dockerfile is there, context is small enough.
cd "${REPO}/src/mcp_server"
echo "Submitting build from $(pwd)..."

source "${REPO}/scripts/build-flags.sh"   # builds run as cortex-build@ (RV-15 part 3)
# Cloud SQL guard (budget spec rev 4): cortex-mcp is not a Cloud SQL client; every deploy still checks that no unregistered client uses the instance.
die() { echo "❌ $*" >&2; exit 1; }
source "${REPO}/scripts/lib/cloud_sql_budget.sh"
check_cloud_sql_budget_nonclient cortex-mcp
refuse_candidate_on_create cortex-mcp   # before the build: a CANDIDATE_TAG deploy of a service that does not exist cannot go --no-traffic (deploy-candidate.sh would only refuse after it)
source "${REPO}/scripts/lib/git-commit.sh"   # S2-114: read the commit BEFORE the build; an unreadable HEAD fails here
compute_commit_stamp src/mcp_server || exit 1
source "${REPO}/scripts/lib/image-digest.sh"   # deploy by digest, never :latest (D-88)
# shellcheck disable=SC2086  # BUILD_FLAGS is intentionally word-split
IMAGE_REF="$(build_image_digest "${REGISTRY}/cortex-mcp" ${BUILD_FLAGS} \
    --tag "${REGISTRY}/cortex-mcp:latest" \
    --project="${PROJECT_ID}" \
    .)"
echo "Built image (deploying this digest): ${IMAGE_REF}"

# Deploy
# This string is the full, authoritative plain-env-var set for cortex-mcp —
# gcloud run deploy --set-env-vars REPLACES the live set rather than merging with
# it, so anything live but missing from this string is silently dropped on deploy.
NEW_ENV_VARS="AUTHZ_ENGINE_MODE=${AUTHZ_ENGINE_MODE_PIN:?run: source scripts/cloud-env.sh},PERMIFY_TENANT_ID=cortex-drive,PERMIFY_MAX_DEPTH=${PERMIFY_MAX_DEPTH},PERMIFY_SCHEMA_VERSION=${PERMIFY_SCHEMA_VERSION},\
ENABLE_SEMANTIC_CANDIDATE_SEARCH=${ENABLE_SEMANTIC_CANDIDATE_SEARCH:-true},\
ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH=${ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH:-true},\
${DOCUMENT_ENV_VARS:?run: source scripts/cloud-env.sh}"

# --- Env-var drift guard --------------------------------------------------
# Same incident class as cortex-gateway's build-deploy-gateway.sh (2026-09-08):
# ENABLE_SEMANTIC_CANDIDATE_SEARCH was turned on live via a one-off
# `gcloud run services update --update-env-vars` and was NOT in this script's
# hardcoded --set-env-vars list — the next run of this script would have
# silently dropped it, no error, no warning. This check compares the plain
# (non-secret) env vars currently live on the service against NEW_ENV_VARS
# above, BEFORE deploying, and aborts if this deploy would drop anything the
# operator hasn't accounted for. See
# documents/architecture/phase-glossary-2026-09-08.md (Phase 2 entry) for the
# full incident writeup (found on cortex-gateway; fixed here pre-emptively
# before it happened here too).
echo "--- Checking for env var drift before deploy..."
CURRENT_ENV_JSON=$(gcloud run services describe cortex-mcp \
    --region "${REGION}" --project "${PROJECT_ID}" \
    --format="json(spec.template.spec.containers[0].env)" 2>/dev/null || echo '{}')

DROPPED_VARS=$(echo "$CURRENT_ENV_JSON" | "${REPO}/.venv/bin/python" -c '
import json, sys
current = json.loads(sys.stdin.read() or "{}")
env_list = (current.get("spec", {}).get("template", {}).get("spec", {})
            .get("containers", [{}])[0].get("env", []) or [])
live_plain_names = {e["name"] for e in env_list if "value" in e}  # excludes secrets (valueFrom)
new_names = {kv.split("=", 1)[0] for kv in sys.argv[1].split(",") if kv}
print("\n".join(sorted(live_plain_names - new_names)))
' "$NEW_ENV_VARS")

if [ -n "$DROPPED_VARS" ]; then
    echo "❌ ABORTING: this deploy would silently drop the following env var(s) —"
    echo "   currently live on cortex-mcp, but missing from this script's"
    echo "   NEW_ENV_VARS list (gcloud run deploy --set-env-vars replaces the full"
    echo "   set, it does not merge):"
    echo "$DROPPED_VARS" | sed 's/^/     - /'
    echo ""
    echo "   Add the missing var(s) to NEW_ENV_VARS above, or if dropping them is"
    echo "   intentional, remove them from the live service directly so this"
    echo "   check stops flagging them. To deploy anyway (not recommended):"
    echo "   ALLOW_ENV_VAR_DROP=true bash scripts/build-deploy-mcp.sh"
    if [ "${ALLOW_ENV_VAR_DROP:-false}" != "true" ]; then
        exit 1
    fi
    echo "   ALLOW_ENV_VAR_DROP=true set — proceeding despite the drop above."
else
    echo "✓ No env var drift — every live plain env var is accounted for."
fi

# Candidate deploy: CANDIDATE_TAG=<tag> → no traffic, tag URL only (RV-15 part 1).
CANDIDATE_SERVICE=cortex-mcp
source "${REPO}/scripts/deploy-candidate.sh"

# shellcheck disable=SC2086  # CANDIDATE_FLAGS is intentionally word-split
# --min-instances ${MCP_MIN_INSTANCES} (scripts/cloud-env.sh; 1: MCP cold start 45 s, owner 2026-12-09). Was 1 (cold-start fix, 2026-11-12, user approved);
# 0 since D-39 (owner 2026-12-08, cost): idle services scale to zero, the first request after idle starts one
# (--cpu-boost speeds that up). Rollback: SERVICE_MIN_INSTANCES=1 and redeploy. (Never put comments inside
# the continued command below: a comment line ends it and silently drops every flag after it.)
# Runtime identity: cortex-mcp@ (RV-15 part 1, mcp-bento-service-accounts-design-2026-11-17.md §4): its 8 secrets,
# invoker on Permify, enqueue on the ingest queue, act as cortex-ingest-invoker@. Never the default Compute account.
gcloud run deploy cortex-mcp ${CANDIDATE_FLAGS} \
    --image "${IMAGE_REF}" \
    --service-account "${MCP_SA:?run: source scripts/cloud-env.sh}" \
    --region "${REGION}" \
    --project "${PROJECT_ID}" \
    --no-allow-unauthenticated \
    --ingress all \
    --port 8080 \
    --memory 1Gi \
    --timeout 600 \
    --min-instances "${MCP_MIN_INSTANCES}" \
    --cpu-boost \
    --max-instances 3 \
    --set-env-vars "${NEW_ENV_VARS}" \
    --set-secrets "NEO4J_URI=NEO4J_URI:latest,NEO4J_USERNAME=NEO4J_USERNAME:latest,\
NEO4J_PASSWORD=NEO4J_PASSWORD:latest,OPENAI_API_KEY=OPENAI_API_KEY:latest,\
TENANT_ID=TENANT_ID:latest,OWNER_USER_ID=OWNER_USER_ID:latest,\
REDIS_URL=REDIS_URL:latest,\
PERMIFY_API_URL=PERMIFY_API_URL:latest"

echo ""
echo "✓ cortex-mcp deployed (ingress all; IAM: only the gateway service account may invoke)"
echo "  URL: $(gcloud run services describe cortex-mcp --region="${REGION}" --project="${PROJECT_ID}" --format='value(status.url)')"
