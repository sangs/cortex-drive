#!/bin/bash
# Build and deploy cortex-bento (HTTP server) to Cloud Run.
: "${SERVICE_MIN_INSTANCES:?source scripts/cloud-env.sh first}"
: "${PERMIFY_MAX_DEPTH:?source scripts/cloud-env.sh first (PERMIFY_MAX_DEPTH from schema_guard.PERMIFY_LOOKUP_DEPTH)}"
# Usage: source scripts/cloud-env.sh && bash scripts/build-deploy-bento.sh
set -euo pipefail

if [ -z "${REGISTRY:-}" ] || [ -z "${REPO:-}" ]; then
    echo "ERROR: REGISTRY and REPO are not set."
    echo "  Run: source scripts/cloud-env.sh  (from project root)"
    exit 1
fi
source "${REPO}/scripts/check-ontology.sh"   # ontology gate (D-22/D-23 P1)

source "${REPO}/scripts/lib/audited_override.sh"
echo "=== cortex-bento: build + deploy ==="

# --- Guest link deadline order (D-109, design 38.1): this build's Bento budget against the gateway config ---
# The new revision cannot answer /health before it is deployed, so the budget is read from its source.
# The value is the registry DEFAULT (env var removed for this read): an exported LINK_READ_BUDGET_S in the operator's shell would
# otherwise be checked here but not what the image runs. A differing env value refuses the deploy.
BENTO_LINK_BUDGET="$(cd "${REPO}/src/mcp_server" && env -u LINK_READ_BUDGET_S "${REPO}/.venv/bin/python" -c 'from domain_registry import LINK_READ_BUDGET_S; print(LINK_READ_BUDGET_S)')"
if [ -n "${LINK_READ_BUDGET_S:-}" ] && [ "${LINK_READ_BUDGET_S}" != "${BENTO_LINK_BUDGET}" ]; then
    echo "❌ ABORTING: LINK_READ_BUDGET_S=${LINK_READ_BUDGET_S} is exported in this shell but domain_registry.py says ${BENTO_LINK_BUDGET}. Unset it (the image uses the registry default)."
    exit 1
fi
echo "--- Checking the guest link deadline order (Bento budget ${BENTO_LINK_BUDGET}s)..."
if ! (cd "${REPO}/cortex-gateway" && node scripts/check_link_deadline_order.js --budget "${BENTO_LINK_BUDGET}"); then
    echo "❌ ABORTING: this Bento budget breaks the guest link deadline order (see above)."
    audited_override SKIP_DEADLINE_ORDER_CHECK build-deploy-bento.sh "guest link deadline order (Bento budget ${BENTO_LINK_BUDGET}s)" || exit 1
fi

# gcloud builds submit --tag only works with a file named exactly 'Dockerfile'.
# Bento uses Dockerfile.bento — copy to a temp context with the right name.
BCTX="/tmp/cortex-bento-ctx"
echo "Preparing build context at ${BCTX}..."
rm -rf "$BCTX"
rsync -a --exclude='__pycache__' --exclude='*.pyc' \
    "${REPO}/src/mcp_server/" "$BCTX/"

# Rename Dockerfile.bento → Dockerfile (only inside the tmp context)
cp "$BCTX/Dockerfile.bento" "$BCTX/Dockerfile"

echo "Context size: $(du -sh "$BCTX" | cut -f1)"

# Build
source "${REPO}/scripts/build-flags.sh"   # builds run as cortex-build@ (RV-15 part 3)
# Cloud SQL guard (budget spec rev 4): cortex-bento is not a Cloud SQL client; every deploy still checks that no unregistered client uses the instance.
die() { echo "❌ $*" >&2; exit 1; }
source "${REPO}/scripts/lib/cloud_sql_budget.sh"
check_cloud_sql_budget_nonclient cortex-bento
refuse_candidate_on_create cortex-bento   # before the build: a CANDIDATE_TAG deploy of a service that does not exist cannot go --no-traffic (deploy-candidate.sh would only refuse after it)
source "${REPO}/scripts/lib/git-commit.sh"   # S2-114: read the commit BEFORE the build; an unreadable HEAD fails here
compute_commit_stamp src/mcp_server || exit 1
source "${REPO}/scripts/lib/image-digest.sh"   # deploy by digest, never :latest (D-88)
# shellcheck disable=SC2086  # BUILD_FLAGS is intentionally word-split
IMAGE_REF="$(build_image_digest "${REGISTRY}/cortex-bento" ${BUILD_FLAGS} \
    --tag "${REGISTRY}/cortex-bento:latest" \
    --project="${PROJECT_ID}" \
    "$BCTX")"
echo "Built image (deploying this digest): ${IMAGE_REF}"

# Deploy
# This string is the full, authoritative plain-env-var set for cortex-bento —
# gcloud run deploy --set-env-vars REPLACES the live set rather than merging with
# it, so anything live but missing from this string is silently dropped on deploy.
# ENABLE_DOCUMENT_DOMAIN (2026-11-10): Bento serves the routing coverage check, the catalog and the panel layouts,
# which must see the document domain exactly as the gateway and MCP do (found by the routing v2 production test).
NEW_ENV_VARS="AUTHZ_ENGINE_MODE=${AUTHZ_ENGINE_MODE_PIN:?run: source scripts/cloud-env.sh},PERMIFY_TENANT_ID=cortex-drive,PERMIFY_MAX_DEPTH=${PERMIFY_MAX_DEPTH},PERMIFY_SCHEMA_VERSION=${PERMIFY_SCHEMA_VERSION},\
ENABLE_DOCUMENT_DOMAIN=${ENABLE_DOCUMENT_DOMAIN:?run: source scripts/cloud-env.sh}"

# --- Env-var drift guard --------------------------------------------------
# Same incident class as cortex-gateway's build-deploy-gateway.sh (2026-09-08):
# a manually-set env var not in this script's hardcoded --set-env-vars list
# gets silently dropped on the next deploy, no error, no warning. This check
# compares the plain (non-secret) env vars currently live on the service
# against NEW_ENV_VARS above, BEFORE deploying, and aborts if this deploy
# would drop anything the operator hasn't accounted for. See
# documents/architecture/phase-glossary-2026-09-08.md (Phase 2 entry) for the
# full incident writeup.
echo "--- Checking for env var drift before deploy..."
CURRENT_ENV_JSON=$(gcloud run services describe cortex-bento \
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
    echo "   currently live on cortex-bento, but missing from this script's"
    echo "   NEW_ENV_VARS list (gcloud run deploy --set-env-vars replaces the full"
    echo "   set, it does not merge):"
    echo "$DROPPED_VARS" | sed 's/^/     - /'
    echo ""
    echo "   Add the missing var(s) to NEW_ENV_VARS above, or if dropping them is"
    echo "   intentional, remove them from the live service directly so this"
    echo "   check stops flagging them. To deploy anyway (not recommended):"
    echo "   ALLOW_ENV_VAR_DROP=true bash scripts/build-deploy-bento.sh"
    if [ "${ALLOW_ENV_VAR_DROP:-false}" != "true" ]; then
        exit 1
    fi
    echo "   ALLOW_ENV_VAR_DROP=true set — proceeding despite the drop above."
else
    echo "✓ No env var drift — every live plain env var is accounted for."
fi

# Candidate deploy: CANDIDATE_TAG=<tag> → no traffic, tag URL only (RV-15 part 1).
CANDIDATE_SERVICE=cortex-bento
source "${REPO}/scripts/deploy-candidate.sh"

# shellcheck disable=SC2086  # CANDIDATE_FLAGS is intentionally word-split
# --min-instances ${SERVICE_MIN_INSTANCES} (scripts/cloud-env.sh). Was 1 (cold-start fix, 2026-11-12, user approved);
# 0 since D-39 (owner 2026-12-08, cost): idle services scale to zero, the first request after idle starts one
# (--cpu-boost speeds that up). Rollback: SERVICE_MIN_INSTANCES=1 and redeploy. (Never put comments inside
# the continued command below: a comment line ends it and silently drops every flag after it.)
# Runtime identity: cortex-bento@ (RV-15 part 1, mcp-bento-service-accounts-design-2026-11-17.md §4): its 8 secrets
# and invoker on Permify only. Never the default Compute account (Editor).
gcloud run deploy cortex-bento ${CANDIDATE_FLAGS} \
    --image "${IMAGE_REF}" \
    --service-account "${BENTO_SA:?run: source scripts/cloud-env.sh}" \
    --region "${REGION}" \
    --project "${PROJECT_ID}" \
    --no-allow-unauthenticated \
    --ingress all \
    --port 8080 \
    --memory 512Mi \
    --timeout 600 \
    --min-instances "${SERVICE_MIN_INSTANCES}" \
    --cpu-boost \
    --max-instances 3 \
    --set-env-vars "${NEW_ENV_VARS}" \
    --set-secrets "NEO4J_URI=NEO4J_URI:latest,NEO4J_USERNAME=NEO4J_USERNAME:latest,\
NEO4J_PASSWORD=NEO4J_PASSWORD:latest,OPENAI_API_KEY=OPENAI_API_KEY:latest,\
TENANT_ID=TENANT_ID:latest,OWNER_USER_ID=OWNER_USER_ID:latest,\
REDIS_URL=REDIS_URL:latest,\
PERMIFY_API_URL=PERMIFY_API_URL:latest"

echo ""
echo "✓ cortex-bento deployed (ingress all; IAM: only the gateway service account may invoke)"
echo "  URL: $(gcloud run services describe cortex-bento --region="${REGION}" --project="${PROJECT_ID}" --format='value(status.url)')"
