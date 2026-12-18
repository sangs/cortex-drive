#!/bin/bash
# Build and deploy cortex-gateway to Cloud Run.
: "${SERVICE_MIN_INSTANCES:?source scripts/cloud-env.sh first}"
: "${PERMIFY_MAX_DEPTH:?source scripts/cloud-env.sh first (PERMIFY_MAX_DEPTH from schema_guard.PERMIFY_LOOKUP_DEPTH)}"
# Usage: source scripts/cloud-env.sh && bash scripts/build-deploy-gateway.sh
set -euo pipefail

if [ -z "${REGISTRY:-}" ] || [ -z "${REPO:-}" ]; then
    echo "ERROR: REGISTRY and REPO are not set."
    echo "  Run: source scripts/cloud-env.sh  (from project root)"
    exit 1
fi

source "${REPO}/scripts/lib/audited_override.sh"
BENTO_URL="${BENTO_URL:-https://cortex-bento-isabiovosq-uc.a.run.app}"   # defined once, before its first use
source "${REPO}/scripts/lib/cloud-run-jobs.sh"
require_candidate_when_followed cortex-gateway   # D-90: no direct traffic deploy while jobs follow this service

echo "=== cortex-gateway: build + deploy ==="

# --- Intent classification regression gate --------------------------------
# First automated pre-deploy test gate in this pipeline (2026-09-21) — nothing
# previously ran cortex-gateway/tests/verify_intent_classification.js before a
# deploy; a broken classifier could ship straight to Cloud Run with nothing
# catching it. Runs before the entity-catalog regen / build steps so a failure
# is caught as cheaply and early as possible. Exercises only the free phases
# (Phase B/R/E) — no OpenAI client passed, so Phase S/embedding behavior isn't
# covered by this gate; that gets validated separately (historical-query
# replay) when intent_keywords.js changes — see
# documents/daily_logs/daily_log-2026-09-21.md.
source "${REPO}/scripts/check-ontology.sh"   # ontology gate (D-22/D-23 P1)
echo "--- Running intent classification regression suite..."
if ! (cd "${REPO}/cortex-gateway" && npm test); then
    echo "❌ ABORTING: cortex-gateway/tests/verify_intent_classification.js failed."
    echo "   Fix the failing case(s) above before deploying — a broken classifier"
    echo "   should never ship. To deploy anyway (not recommended):"
    echo "   SKIP_INTENT_TESTS=true SKIP_INTENT_TESTS_REASON=\"<15+ chars>\" bash scripts/build-deploy-gateway.sh  (audited)"
    audited_override SKIP_INTENT_TESTS build-deploy-gateway.sh "intent classification regression suite" || exit 1
fi
echo "✓ Intent classification regression suite passed"

# --- Guest link deadline order (D-109, guest-grouped design 38.1) ------------------------------------------------
# Bento link_read_budget_s (live Bento /health) < gateway live_read_deadline_seconds < UI wait, from
# cortex-gateway/config/share_links.json. A wrong order, or an unreadable /health, fails here, before the build and before
# any traffic (deploy Bento first when its budget changes). Override (audited, not recommended): SKIP_DEADLINE_ORDER_CHECK=true SKIP_DEADLINE_ORDER_CHECK_REASON="<15+ chars>".
echo "--- Checking the guest link deadline order..."
if ! (cd "${REPO}/cortex-gateway" \
      && BENTO_SERVER_URL="${BENTO_URL}" \
         BENTO_ID_TOKEN="$(gcloud auth print-identity-token --audiences="${BENTO_URL}" 2>/dev/null || gcloud auth print-identity-token)" \
         node scripts/check_link_deadline_order.js); then
    echo "❌ ABORTING: the guest link deadline order is wrong or Bento /health is unreadable (see above)."
    audited_override SKIP_DEADLINE_ORDER_CHECK build-deploy-gateway.sh "guest link deadline order" || exit 1
fi

# Regenerate entity catalog from Neo4j before building the image.
# The catalog is bundled into the Docker image and loaded at gateway startup for
# Phase E (entity name lookup) of the intent classifier. Non-blocking: if Neo4j
# is unreachable, the previous catalog is used and a warning is printed.
ENTITY_CATALOG_PATH="${REPO}/cortex-gateway/config/entity_catalog.json"
echo "--- Generating entity catalog from Neo4j..."
if "${REPO}/.venv/bin/python" "${REPO}/scripts/generate_entity_catalog.py"; then
    echo "✓ Entity catalog updated"
    # Commit the regenerated catalog locally so the repo's committed copy never
    # silently drifts from what's actually baked into the deployed image — but
    # never push automatically (this script runs manually from whatever branch is
    # checked out; auto-pushing could land on a branch the operator didn't intend).
    if ! git -C "$REPO" diff --quiet -- "$ENTITY_CATALOG_PATH"; then
        git -C "$REPO" add "$ENTITY_CATALOG_PATH"
        git -C "$REPO" commit -m "chore: auto-regenerate entity_catalog.json (pre-deploy)" -- "$ENTITY_CATALOG_PATH"
        echo "✓ entity_catalog.json changed — committed locally on branch $(git -C "$REPO" branch --show-current)."
        echo "  >>> Remember to 'git push' this commit — it was NOT pushed automatically. <<<"
    else
        echo "  (entity_catalog.json unchanged since last commit — nothing to commit)"
    fi
else
    echo "⚠ Entity catalog generation failed — using existing catalog from last deploy"
fi

# Build minimal context — gateway Dockerfile needs cortex-gateway/ + prompts/ as siblings.
# Cannot submit from repo root (full repo too large for Cloud Build upload).
BCTX="/tmp/cortex-gateway-ctx"
echo "Preparing build context at ${BCTX}..."
rm -rf "$BCTX"
mkdir -p "$BCTX/cortex-gateway/config" "$BCTX/cortex-gateway/utils" "$BCTX/cortex-gateway/scripts" "$BCTX/prompts"

cp "$REPO/cortex-gateway/Dockerfile"        "$BCTX/"
cp "$REPO/cortex-gateway/package.json"      "$BCTX/cortex-gateway/"
cp "$REPO/cortex-gateway/package-lock.json" "$BCTX/cortex-gateway/"
cp "$REPO/cortex-gateway/index.js"          "$BCTX/cortex-gateway/"
# config/, utils/ and prompts/ ship exactly git's tracked files, sub-folders included: a flat cp skipped
# utils/authz_engine/ (2026-12-18), and a whole-folder copy would ship any stray untracked file (.env, logs).
(cd "$REPO" && git ls-files -z cortex-gateway/config cortex-gateway/utils prompts) | while IFS= read -r -d '' f; do
  mkdir -p "$BCTX/$(dirname "$f")"; cp "$REPO/$f" "$BCTX/$f"
done
# Every gateway script goes into the build context; the Dockerfile's COPY line is the ONE list of what the image ships
# (tests/verify_image_scripts.js). A second hand list here missed two new scripts on 2026-12-17.
cp "$REPO/cortex-gateway/scripts/"*.js "$BCTX/cortex-gateway/scripts/"
# Fail loudly if any git-tracked file the image needs is missing from the build context.
MISSING_CTX="$(cd "$REPO" && git ls-files cortex-gateway/config cortex-gateway/utils prompts | while IFS= read -r f; do [ -f "$BCTX/$f" ] || echo "$f"; done)"
if [ -n "$MISSING_CTX" ]; then
  echo "❌ ABORTING: build context is missing tracked files:"; echo "$MISSING_CTX"; exit 1
fi

echo "Context size: $(du -sh "$BCTX" | cut -f1)"

# Build
cd "$BCTX"
# Cloud SQL budget guard BEFORE the build (budget spec rev 4: a refused deploy must not first spend a build). Registry: scripts/config/cloud-sql-clients.conf
die() { echo "❌ $*" >&2; exit 1; }
source "${REPO:?run: source scripts/cloud-env.sh}/scripts/lib/gcloud_probe.sh"
source "${REPO}/scripts/lib/cloud_sql_budget.sh"
CSQ_DEPLOYING=cortex-gateway
check_cloud_sql_budget
refuse_candidate_on_create cortex-gateway   # before the build: a CANDIDATE_TAG deploy of a service that does not exist cannot go --no-traffic (deploy-candidate.sh would only refuse after it)
source "${REPO}/scripts/lib/git-commit.sh"   # S2-114: read the commit BEFORE the build; an unreadable HEAD fails here
compute_commit_stamp cortex-gateway prompts || exit 1
GATEWAY_MAX_INSTANCES="$(cloud_sql_client_max cortex-gateway)"
source "${REPO}/scripts/build-flags.sh"   # builds run as cortex-build@ (RV-15 part 3)
source "${REPO}/scripts/lib/image-digest.sh"   # deploy by digest, never :latest (D-88)
# shellcheck disable=SC2086  # BUILD_FLAGS is intentionally word-split
IMAGE_REF="$(build_image_digest "${REGISTRY}/cortex-gateway" ${BUILD_FLAGS} \
    --tag "${REGISTRY}/cortex-gateway:latest" \
    --project="$PROJECT_ID" \
    .)"
echo "Built image (deploying this digest): ${IMAGE_REF}"

# Deploy
MCP_URL="${MCP_URL:-https://cortex-mcp-isabiovosq-uc.a.run.app}"
APP_DOMAIN="${APP_DOMAIN:-https://app.cortex-drive.com}"

CLOUD_SQL_CONN="cortex-drive-496915:us-central1:cortex-openfga-db"

# This string is the full, authoritative plain-env-var set for cortex-gateway —
# gcloud run deploy --set-env-vars REPLACES the live set rather than merging with
# it, so anything live but missing from this string is silently dropped on deploy.
# The owner's OTHER Clerk sign-ins that act as the owner (S2-42, utils/identity.js). ';'-separated
# (',' is gcloud's own separator). Production OWNER_USER_ID itself is always included by the gateway.
#   user_3LFIHAyUMoFU4p7J321fqf5mDzo = sangeethavijayl@cortex-drive.com (added 2026-10-26)
OWNER_CLERK_SUBS="${OWNER_CLERK_SUBS:-user_3LFIHAyUMoFU4p7J321fqf5mDzo}"
# ROUTING_V2 defaults to "true" (everyone, owner direction 2026-12-15, D-61; System One/Jev rides on it, guests excluded).
# Before that it was "owner" (platform owner only, live since 2026-11-10). Until
# 2026-11-12 it defaulted to "off", and a deploy without ROUTING_V2 exported silently turned routing v2 off (gateway
# 00116; caught by the post-deploy check: 5.7 answered from general knowledge again).
# BRIDGE_PLAN defaults to "true" (everyone, owner 2026-12-15, D-62; model path kept as fallback). Before: "owner",
# bridge questions answered without a model for the platform owner (design
# bridge-pipeline-without-model-design-2026-11-13.md §9 step 3, approved 2026-11-13). "off" restores the model path.
# ROUTING_EARLY_ANSWERS defaults to "all": the simple answers (greeting, overview, out of scope) for every user, apart
# from the smarter routing (S2-102 §3.4, owner agreed 2026-11-23). "owner" or "off" narrows it again.
NEW_ENV_VARS="ENABLE_DOCUMENT_DOMAIN=${ENABLE_DOCUMENT_DOMAIN:?run: source scripts/cloud-env.sh},MCP_SERVER_URL=${MCP_URL},OWNER_CLERK_SUBS=${OWNER_CLERK_SUBS},BENTO_SERVER_URL=${BENTO_URL},NODE_ENV=production,ALLOWED_ORIGIN=${APP_DOMAIN},\
CLOUD_SQL_INSTANCE=${CLOUD_SQL_CONN},DB_NAME=cortexdrive_app,DB_USER=cortex-app-user,\
AUTHZ_ENGINE_MODE=${AUTHZ_ENGINE_MODE_PIN:?run: source scripts/cloud-env.sh},PERMIFY_TENANT_ID=cortex-drive,PERMIFY_MAX_DEPTH=${PERMIFY_MAX_DEPTH},AUTHZ_OUTBOX_ENABLED=${AUTHZ_OUTBOX_ENABLED},PERMIFY_SCHEMA_VERSION=${PERMIFY_SCHEMA_VERSION},\
CLERK_ORG_ID=org_3E0FtIXiFM6DHwXg05sEVvq2mi0,\
ENABLE_SEMANTIC_CANDIDATE_SEARCH=${ENABLE_SEMANTIC_CANDIDATE_SEARCH:-true},\
ROUTING_V2=${ROUTING_V2:-true},\
BRIDGE_PLAN=${BRIDGE_PLAN:-true},\
ROUTING_EARLY_ANSWERS=${ROUTING_EARLY_ANSWERS:-all},\
FINOPS_PROJECT=${FINOPS_PROJECT:?run: source scripts/cloud-env.sh},USAGE_PROJECT=${PROJECT_ID}"

# --- Env-var drift guard --------------------------------------------------
# Incident 2026-09-08: ENABLE_SEMANTIC_CANDIDATE_SEARCH was turned on live via a
# one-off `gcloud run services update --update-env-vars`, then silently dropped
# by the next run of this script (--set-env-vars replaces, not merges) — no
# error, no warning, just a feature that quietly stopped working. Misdiagnosed
# for two test rounds as an LLM prompt-following bug before the real cause was
# found. This check compares the plain (non-secret) env vars currently live on
# the service against NEW_ENV_VARS above, BEFORE deploying, and aborts if this
# deploy would drop anything the operator hasn't accounted for. See
# documents/architecture/phase-glossary-2026-09-08.md (Phase 2 entry) for the
# full incident writeup.
echo "--- Checking for env var drift before deploy..."
CURRENT_ENV_JSON=$(gcloud run services describe cortex-gateway \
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

# Changed values (2026-11-12): a live plain var this deploy would set to a different value. Same silent failure as a
# dropped var (ROUTING_V2 owner → off), so it aborts too unless the change is intended.
CHANGED_VARS=$(echo "$CURRENT_ENV_JSON" | "${REPO}/.venv/bin/python" -c '
import json, sys
current = json.loads(sys.stdin.read() or "{}")
env_list = (current.get("spec", {}).get("template", {}).get("spec", {})
            .get("containers", [{}])[0].get("env", []) or [])
live = {e["name"]: e["value"] for e in env_list if "value" in e}
new = dict(kv.split("=", 1) for kv in sys.argv[1].split(",") if "=" in kv)
print("\n".join(f"{k}: {live[k]} -> {new[k]}" for k in sorted(live.keys() & new.keys()) if live[k] != new[k]))
' "$NEW_ENV_VARS")
if [ -n "$CHANGED_VARS" ]; then
    echo "❌ ABORTING: this deploy would change live env var value(s) on cortex-gateway:"
    echo "$CHANGED_VARS" | sed 's/^/     - /'
    echo "   Export the live value before deploying (e.g. ROUTING_V2=owner), or if the change is intended:"
    echo "   ALLOW_ENV_VAR_CHANGE=true bash scripts/build-deploy-gateway.sh"
    if [ "${ALLOW_ENV_VAR_CHANGE:-false}" != "true" ]; then
        exit 1
    fi
    echo "   ALLOW_ENV_VAR_CHANGE=true set — proceeding with the change above."
fi

if [ -n "$DROPPED_VARS" ]; then
    echo "❌ ABORTING: this deploy would silently drop the following env var(s) —"
    echo "   currently live on cortex-gateway, but missing from this script's"
    echo "   NEW_ENV_VARS list (gcloud run deploy --set-env-vars replaces the full"
    echo "   set, it does not merge):"
    echo "$DROPPED_VARS" | sed 's/^/     - /'
    echo ""
    echo "   Add the missing var(s) to NEW_ENV_VARS above, or if dropping them is"
    echo "   intentional, remove them from the live service directly so this"
    echo "   check stops flagging them. To deploy anyway (not recommended):"
    echo "   ALLOW_ENV_VAR_DROP=true bash scripts/build-deploy-gateway.sh"
    if [ "${ALLOW_ENV_VAR_DROP:-false}" != "true" ]; then
        exit 1
    fi
    echo "   ALLOW_ENV_VAR_DROP=true set — proceeding despite the drop above."
else
    echo "✓ No env var drift — every live plain env var is accounted for."
fi

# --- Optional secrets -------------------------------------------------------
# --set-secrets REPLACES the full secret set (same as --set-env-vars), and deploying a mapping
# to a secret that doesn't exist fails the deploy. So optional secrets are attached only if they
# exist in Secret Manager. Runbook:
# documents/security/trial-key-and-query-cache-redis-rollout-2026-09-29.md
OPTIONAL_SECRETS=""
if gcloud secrets describe QUERY_CACHE_REDIS_URL --project "${PROJECT_ID}" >/dev/null 2>&1; then
    OPTIONAL_SECRETS+=",QUERY_CACHE_REDIS_URL=QUERY_CACHE_REDIS_URL:latest"
    echo "✓ QUERY_CACHE_REDIS_URL secret found — /query cache will use its dedicated Redis"
else
    echo "  QUERY_CACHE_REDIS_URL secret not found — /query cache shares REDIS_URL"
fi
# TypeSafe Jev production key (System One, D-59, B1): attached only once the owner has created it. Without it the
# gateway logs "[SYSTEM1] … not_configured" and routes with routing v2 only (no error). The eval key
# TYPESAFE_API_KEY_EVAL is never mounted here (B3: separate keys per environment).
if gcloud secrets describe TYPESAFE_API_KEY --project "${PROJECT_ID}" >/dev/null 2>&1; then
    OPTIONAL_SECRETS+=",TYPESAFE_API_KEY=TYPESAFE_API_KEY:latest"
    echo "✓ TYPESAFE_API_KEY secret found — System One (Jev) can run for its audience"
else
    echo "  TYPESAFE_API_KEY secret not found — System One falls back to routing v2"
fi
# Trial API key access is deliberately NOT wired here (no use case as of 2026-09-29; the
# gateway rejects x-api-key unless PUBLIC_TRIAL_API_KEY/USER_ID/TENANT_ID are all set).
# Refuse to deploy if someone set any of them on the live service out-of-band.
if echo "$CURRENT_ENV_JSON" | grep -q '"PUBLIC_TRIAL_'; then
    echo "❌ ABORTING: a PUBLIC_TRIAL_* variable is set on the live cortex-gateway service."
    echo "   Trial key access is meant to be off in production — see the runbook above."
    exit 1
fi

# Candidate deploy: CANDIDATE_TAG=<tag> → no traffic, tag URL only (shared with MCP / Bento).
CANDIDATE_SERVICE=cortex-gateway
source "${REPO}/scripts/deploy-candidate.sh"

# shellcheck disable=SC2086  # CANDIDATE_FLAGS is intentionally word-split
# --min-instances ${SERVICE_MIN_INSTANCES} (scripts/cloud-env.sh). Was 1 (cold-start fix, 2026-11-12, user approved);
# 0 since D-39 (owner 2026-12-08, cost): idle services scale to zero, the first request after idle starts one
# (--cpu-boost speeds that up). Rollback: SERVICE_MIN_INSTANCES=1 and redeploy. (Never put comments inside
# the continued command below: a comment line ends it and silently drops every flag after it.)
gcloud run deploy cortex-gateway ${CANDIDATE_FLAGS} \
    --image "${IMAGE_REF}" \
    --region "${REGION}" \
    --project "${PROJECT_ID}" \
    --allow-unauthenticated \
    --port 8080 \
    --memory 512Mi \
    --timeout 600 \
    --min-instances "${SERVICE_MIN_INSTANCES}" \
    --cpu-boost \
    --max-instances "$GATEWAY_MAX_INSTANCES" \
    --service-account "${GATEWAY_SA:?run: source scripts/cloud-env.sh}" \
    --add-cloudsql-instances "${CLOUD_SQL_CONN}" \
    --set-env-vars "${NEW_ENV_VARS}" \
    --set-secrets "OPENAI_API_KEY=OPENAI_API_KEY:latest,CLERK_SECRET_KEY=CLERK_SECRET_KEY:latest,\
TENANT_ID=TENANT_ID:latest,OWNER_USER_ID=OWNER_USER_ID:latest,\
GATEWAY_SHARE_SECRET=GATEWAY_SHARE_SECRET:latest,\
REDIS_URL=REDIS_URL:latest,\
PERMIFY_API_URL=PERMIFY_API_URL:latest,\
DB_PASSWORD=CORTEX_APP_DB_PASSWORD:latest,\
CLERK_WEBHOOK_SECRET=CLERK_WEBHOOK_SECRET:latest,\
RESEND_API_KEY=RESEND_API_KEY:latest${OPTIONAL_SECRETS}"

# --- Organization membership reconcile (S2-46, 2026-10-28) -------------------
# Clerk is the source of truth; Permify org#member/org#admin must match it. The Clerk webhook keeps
# them in step; this catches any missed event. Secrets are read into this subshell only, never echoed.
echo "--- Reconciling organization membership (Clerk → Permify)..."
if ! (
    export CLERK_SECRET_KEY="$(gcloud secrets versions access latest --secret=CLERK_SECRET_KEY --project "${PROJECT_ID}")"
    export PERMIFY_API_URL="$(gcloud secrets versions access latest --secret=PERMIFY_API_URL --project "${PROJECT_ID}")"
    export OWNER_USER_ID="$(gcloud secrets versions access latest --secret=OWNER_USER_ID --project "${PROJECT_ID}")"
    export AUTHZ_ENGINE_MODE="${AUTHZ_ENGINE_MODE_PIN:?run: source scripts/cloud-env.sh}"   # pinned from scripts/config/authz-engine-mode.conf
    export OWNER_CLERK_SUBS="${OWNER_CLERK_SUBS}"
    export PERMIFY_API_TOKEN="$(gcloud auth print-identity-token --audiences="${PERMIFY_API_URL}" 2>/dev/null || gcloud auth print-identity-token)"
    cd "${REPO}/cortex-gateway" && node scripts/reconcile_org_membership.js --apply
); then
    echo "❌ Membership reconcile failed (the gateway is deployed). Re-run:"
    echo "   cd cortex-gateway && node scripts/reconcile_org_membership.js --apply  (with the env above)"
    exit 1
fi
echo "✓ Organization membership reconciled"

# --- Offboarding orphan sweep (S2-50, 2026-11-20) ------------------------------
# People whose Clerk account is gone but who still hold access, content, invitations, links or history are
# offboarded with the same routine as the user.deleted webhook (backstop for a missed or failed webhook).
# Needs the live Bento (/owner_ids, /owned_nodes, /transfer_owner) and the app database through the Cloud SQL
# Auth Proxy. OFFBOARDING_SWEEP_DRY_RUN=1 reports without changing anything. Secrets stay in this subshell.
SWEEP_MODE="--apply"
if [ "${OFFBOARDING_SWEEP_DRY_RUN:-}" = "1" ]; then SWEEP_MODE=""; fi
echo "--- Offboarding sweep (${SWEEP_MODE:-dry run})..."
if ! lsof -i :5432 >/dev/null 2>&1; then
    nohup cloud-sql-proxy "${CLOUD_SQL_CONN}" --port 5432 >/dev/null 2>&1 &
    sleep 4
fi
if ! (
    export CLERK_SECRET_KEY="$(gcloud secrets versions access latest --secret=CLERK_SECRET_KEY --project "${PROJECT_ID}")"
    export PERMIFY_API_URL="$(gcloud secrets versions access latest --secret=PERMIFY_API_URL --project "${PROJECT_ID}")"
    export OWNER_USER_ID="$(gcloud secrets versions access latest --secret=OWNER_USER_ID --project "${PROJECT_ID}")"
    export TENANT_ID="$(gcloud secrets versions access latest --secret=TENANT_ID --project "${PROJECT_ID}")"
    export REDIS_URL="$(gcloud secrets versions access latest --secret=REDIS_URL --project "${PROJECT_ID}")"
    export DB_PASSWORD="$(gcloud secrets versions access latest --secret=CORTEX_APP_DB_PASSWORD --project "${PROJECT_ID}")"
    PUBLIC_TRIAL_USER_ID="$(gcloud secrets versions access latest --secret=PUBLIC_TRIAL_USER_ID --project "${PROJECT_ID}" 2>/dev/null || true)"
    export PUBLIC_TRIAL_USER_ID
    export AUTHZ_ENGINE_MODE="${AUTHZ_ENGINE_MODE_PIN:?run: source scripts/cloud-env.sh}"   # pinned from scripts/config/authz-engine-mode.conf
    export OWNER_CLERK_SUBS="${OWNER_CLERK_SUBS}"
    export DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME=cortexdrive_app DB_USER=cortex-app-user
    export BENTO_SERVER_URL="${BENTO_URL}"
    export BENTO_ID_TOKEN="$(gcloud auth print-identity-token --audiences="${BENTO_URL}" 2>/dev/null || gcloud auth print-identity-token)"
    export PERMIFY_API_TOKEN="$(gcloud auth print-identity-token --audiences="${PERMIFY_API_URL}" 2>/dev/null || gcloud auth print-identity-token)"
    # Through maintenance_run.js so the sweep takes the same advisory lock as the job (never two sweeps at once) and runs
    # with DB_POOL_MAX=1 (config child_env). Mode offboarding_sweep polls for the lock when applying.
    export MAINTENANCE_FLAG="${SWEEP_MODE}"
    cd "${REPO}/cortex-gateway" && node scripts/maintenance_run.js --mode=offboarding_sweep
); then
    echo "❌ Offboarding sweep failed or refused (the gateway is deployed). Re-run:"
    echo "   cd cortex-gateway && MAINTENANCE_FLAG=[--apply] node scripts/maintenance_run.js --mode=offboarding_sweep  (with the env above)"
    exit 1
fi
echo "✓ Offboarding sweep done"

echo ""
echo "✓ cortex-gateway deployed"
echo "  Custom domain: https://api.cortex-drive.com"
echo "  Raw URL: $(gcloud run services describe cortex-gateway --region="${REGION}" --project="${PROJECT_ID}" --format='value(status.url)')"
