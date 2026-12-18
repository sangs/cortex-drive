#!/bin/bash
# Build and deploy cortex-ui (Next.js frontend) to Cloud Run.
# Usage: source scripts/cloud-env.sh && bash scripts/build-deploy-ui.sh
set -euo pipefail

if [ -z "${REGISTRY:-}" ] || [ -z "${REPO:-}" ] || [ -z "${CLERK_PK:-}" ]; then
    echo "ERROR: REGISTRY, REPO, or CLERK_PK is not set."
    echo "  Run: source scripts/cloud-env.sh  (from project root)"
    echo "  CLERK_PK is read from cortex-chat-ui/.env.local.clerk-prod"
    exit 1
fi

API_DOMAIN="${API_DOMAIN:-https://api.cortex-drive.com}"
APP_DOMAIN="${APP_DOMAIN:-https://app.cortex-drive.com}"

echo "=== cortex-ui: build + deploy ==="
echo "  NEXT_PUBLIC_GATEWAY_URL = ${API_DOMAIN}"

# Build minimal context — public/videos/ is hundreds of MB and must be excluded.
# Next.js Dockerfile uses ARG (not ENV) so build-time vars need --build-arg via cloudbuild.yaml.
BCTX="/tmp/cortex-ui-ctx"
echo "Preparing build context at ${BCTX}..."
rm -rf "$BCTX" && mkdir -p "$BCTX"

rsync -a \
    --exclude='node_modules' \
    --exclude='.next' \
    --exclude='.env*' \
    --exclude='public/videos' \
    "${REPO}/cortex-chat-ui/" "$BCTX/"

echo "Context size: $(du -sh "$BCTX" | cut -f1)"

# Write cloudbuild.yaml with build args (required for ARG-based Dockerfiles)
cat > "$BCTX/cloudbuild.yaml" << EOF
steps:
- name: 'gcr.io/cloud-builders/docker'
  args:
    - 'build'
    - '--build-arg'
    - 'NEXT_PUBLIC_GATEWAY_URL=${API_DOMAIN}'
    - '--build-arg'
    - 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${CLERK_PK}'
    - '--build-arg'
    - 'NEXT_PUBLIC_ENABLE_DOCUMENT_SOURCES=${DOCUMENTS_ENABLED:?run: source scripts/cloud-env.sh}'
    - '-t'
    - '${REGISTRY}/cortex-ui:latest'
    - '.'
images:
- '${REGISTRY}/cortex-ui:latest'
timeout: '1200s'
EOF

# Build (~5 min for Next.js compile)
source "${REPO}/scripts/build-flags.sh"   # builds run as cortex-build@ (RV-15 part 3)
# Cloud SQL guard (budget spec rev 4): cortex-ui is not a Cloud SQL client; every deploy still checks that no unregistered client uses the instance.
die() { echo "❌ $*" >&2; exit 1; }
source "${REPO}/scripts/lib/cloud_sql_budget.sh"
check_cloud_sql_budget_nonclient cortex-ui
refuse_candidate_on_create cortex-ui   # before the build: a CANDIDATE_TAG deploy of a service that does not exist cannot go --no-traffic (deploy-candidate.sh would only refuse after it)
source "${REPO}/scripts/lib/git-commit.sh"   # S2-114: read the commit BEFORE the build; an unreadable HEAD fails here
compute_commit_stamp cortex-chat-ui ':(exclude)cortex-chat-ui/public/videos' || exit 1
source "${REPO}/scripts/lib/image-digest.sh"   # deploy by digest, never :latest (D-88)
# shellcheck disable=SC2086  # BUILD_FLAGS is intentionally word-split
IMAGE_REF="$(build_image_digest "${REGISTRY}/cortex-ui" ${BUILD_FLAGS} \
    --config "$BCTX/cloudbuild.yaml" \
    --project="${PROJECT_ID}" \
    "$BCTX")"
echo "Built image (deploying this digest): ${IMAGE_REF}"

# Deploy
# Read current plain env vars first so runtime-rotated GUEST_PROFILE_URL is preserved unless
# explicitly overridden by GUEST_PROFILE_URL in the caller's shell (S4-10).
echo "--- Checking for env var drift before deploy..."
CURRENT_ENV_JSON=$(gcloud run services describe cortex-ui \
    --region "${REGION}" --project "${PROJECT_ID}" \
    --format="json(spec.template.spec.containers[0].env)" 2>/dev/null || echo '{}')

LIVE_GUEST_PROFILE_URL=$(echo "$CURRENT_ENV_JSON" | "${REPO}/.venv/bin/python" -c '
import json, sys
current = json.loads(sys.stdin.read() or "{}")
env_list = (current.get("spec", {}).get("template", {}).get("spec", {})
            .get("containers", [{}])[0].get("env", []) or [])
for e in env_list:
    if e.get("name") == "GUEST_PROFILE_URL" and "value" in e:
        print(e["value"])
        break
')
if [ "${GUEST_PROFILE_URL+set}" = "set" ]; then
    EFFECTIVE_GUEST_PROFILE_URL="${GUEST_PROFILE_URL}"
else
    EFFECTIVE_GUEST_PROFILE_URL="${LIVE_GUEST_PROFILE_URL}"
fi

# This string is the full, authoritative plain-env-var set for cortex-ui —
# gcloud run deploy --set-env-vars REPLACES the live set rather than merging with
# it, so anything live but missing from this string is silently dropped on deploy.
NEW_ENV_VARS="NEXT_PUBLIC_GATEWAY_URL=${API_DOMAIN},NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${CLERK_PK},GUEST_PROFILE_URL=${EFFECTIVE_GUEST_PROFILE_URL}"

# --- Env-var drift guard --------------------------------------------------
# Same incident class as cortex-gateway's build-deploy-gateway.sh (2026-09-08):
# a manually-set env var not in this script's hardcoded --set-env-vars list
# gets silently dropped on the next deploy, no error, no warning. This check
# compares the plain (non-secret) env vars currently live on the service
# against NEW_ENV_VARS above, BEFORE deploying, and aborts if this deploy
# would drop anything the operator hasn't accounted for. See
# documents/architecture/phase-glossary-2026-09-08.md (Phase 2 entry) for the
# full incident writeup.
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
    echo "   currently live on cortex-ui, but missing from this script's"
    echo "   NEW_ENV_VARS list (gcloud run deploy --set-env-vars replaces the full"
    echo "   set, it does not merge):"
    echo "$DROPPED_VARS" | sed 's/^/     - /'
    echo ""
    echo "   Add the missing var(s) to NEW_ENV_VARS above, or if dropping them is"
    echo "   intentional, remove them from the live service directly so this"
    echo "   check stops flagging them. To deploy anyway (not recommended):"
    echo "   ALLOW_ENV_VAR_DROP=true bash scripts/build-deploy-ui.sh"
    if [ "${ALLOW_ENV_VAR_DROP:-false}" != "true" ]; then
        exit 1
    fi
    echo "   ALLOW_ENV_VAR_DROP=true set — proceeding despite the drop above."
else
    echo "✓ No env var drift — every live plain env var is accounted for."
fi

# Candidate deploy: CANDIDATE_TAG=<tag> → no traffic, tag URL only (shared with gateway / MCP / Bento).
# Note: Clerk's production instance only accepts the app domain, so signed-in checks happen after promotion.
CANDIDATE_SERVICE=cortex-ui
source "${REPO}/scripts/deploy-candidate.sh"

# shellcheck disable=SC2086  # CANDIDATE_FLAGS is intentionally word-split
gcloud run deploy cortex-ui ${CANDIDATE_FLAGS} \
    --image "${IMAGE_REF}" \
    --service-account "${UI_SA:?run: source scripts/cloud-env.sh}" \
    --region "${REGION}" \
    --project "${PROJECT_ID}" \
    --allow-unauthenticated \
    --port 3000 \
    --memory 1Gi \
    --min-instances 0 \
    --max-instances 3 \
    --set-env-vars "${NEW_ENV_VARS}" \
    --set-secrets "CLERK_SECRET_KEY=CLERK_SECRET_KEY:latest"

echo ""
echo "✓ cortex-ui deployed"
echo "  Custom domain: ${APP_DOMAIN}"
echo "  Raw URL: $(gcloud run services describe cortex-ui --region="${REGION}" --project="${PROJECT_ID}" --format='value(status.url)')"
