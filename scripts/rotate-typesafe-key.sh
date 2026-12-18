#!/usr/bin/env bash
# Create or rotate a TypeSafe (Jev) API key in Secret Manager — run by the OWNER in their own Terminal window.
#
#   bash scripts/rotate-typesafe-key.sh prod            # add the new key   (TYPESAFE_API_KEY, gateway; D-59 B1/B3/B5)
#   bash scripts/rotate-typesafe-key.sh prod --retire   # after checking it works: disable the older versions
#   bash scripts/rotate-typesafe-key.sh eval [--retire] # TYPESAFE_API_KEY_EVAL (offline evaluation; D-2)
#   add --dry-run to any of the above to print the plan without changing anything.
#
# Why two runs: a new version is served as `latest` at once (any new instance reads it), so the old version is kept
# enabled until the new key is confirmed working. Order: 1) new key in the TypeSafe console; 2) this script (adds);
# 3) prod: redeploy the gateway (bash scripts/build-deploy-gateway.sh) and check [SYSTEM1] decisions with
# source=system_one in the logs; 4) this script with --retire; 5) delete the old key in the TypeSafe console.
# ROLLBACK (bad new key): disable the NEW version (`gcloud secrets versions disable <new> --secret=…`) so `latest`
# falls back to the previous enabled one, then redeploy. Keys expire after the period set in TypeSafe (30 days).
#
# The key is read hidden (read -s), never echoed, never in argv, files or history, and cleared at the end.
# Claude never runs this script and never reads the value (runbook rule).
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-cortex-drive-496915}"
WHICH="${1:-}"; shift || true
RETIRE=false; DRY=false
for a in "$@"; do case "$a" in --retire) RETIRE=true ;; --dry-run) DRY=true ;; *) echo "unknown option $a"; exit 2 ;; esac; done
case "$WHICH" in
  prod) SECRET=TYPESAFE_API_KEY;      ENV_LABEL=prod
        READER="serviceAccount:${GATEWAY_SA:-cortex-gateway@${PROJECT_ID}.iam.gserviceaccount.com}" ;;   # = cloud-env.sh GATEWAY_SA
  eval) SECRET=TYPESAFE_API_KEY_EVAL; ENV_LABEL=eval
        READER="serviceAccount:cortex-eval@${PROJECT_ID}.iam.gserviceaccount.com" ;;   # setup-eval-identities.sh
  *) echo "usage: bash scripts/rotate-typesafe-key.sh prod|eval [--retire] [--dry-run]"; exit 2 ;;
esac
run() { if $DRY; then echo "DRY-RUN: $*"; else "$@"; fi; }

echo "Project: ${PROJECT_ID}   Secret: ${SECRET}   Reader: ${READER#serviceAccount:}"

# Existence: only NOT_FOUND means "create"; any other error (auth, permission, wrong project) stops here.
if ERR=$(gcloud secrets describe "$SECRET" --project="$PROJECT_ID" --format="value(name)" 2>&1 >/dev/null); then EXISTS=true
elif echo "$ERR" | grep -q "NOT_FOUND"; then EXISTS=false
else echo "Cannot read ${SECRET} (not a 'not found' error) — nothing changed:"; echo "$ERR" | head -3; exit 1; fi

enabled_versions() { gcloud secrets versions list "$SECRET" --project="$PROJECT_ID" --filter="state=ENABLED" \
                       --sort-by=~createTime --format="value(name.basename())"; }

check_readers() {   # least privilege is checked, not claimed
    local others
    others=$(gcloud secrets get-iam-policy "$SECRET" --project="$PROJECT_ID" \
               --flatten="bindings[].members" --filter="bindings.role:roles/secretmanager.secretAccessor" \
               --format="value(bindings.members)" | grep -v -x "$READER" || true)
    if [ -n "$others" ]; then echo "WARNING: other secret-level readers of ${SECRET}:"; echo "$others" | sed 's/^/  - /'
    else echo "Secret-level readers: ${READER#serviceAccount:} only (project-level grants are not shown here)."; fi
}

if $RETIRE; then
    $EXISTS || { echo "${SECRET} does not exist."; exit 1; }
    VERSIONS=$(enabled_versions)
    NEWEST=$(echo "$VERSIONS" | head -1)
    [ -n "$NEWEST" ] || { echo "No enabled version found — nothing changed."; exit 1; }
    echo "Keeping version ${NEWEST} (newest). Disabling the other enabled versions:"
    for v in $(echo "$VERSIONS" | tail -n +2); do
        run gcloud secrets versions disable "$v" --secret="$SECRET" --project="$PROJECT_ID" --quiet >/dev/null \
            || { echo "FAILED to disable version ${v} — stop and check permissions." >&2; exit 1; }
        echo "  disabled ${v}"
    done
    $DRY || { LEFT=$(enabled_versions | wc -l | tr -d ' '); [ "$LEFT" = 1 ] || { echo "Expected 1 enabled version, found ${LEFT}." >&2; exit 1; }; }
    check_readers
    echo "Next: delete the old key in the TypeSafe console."
    exit 0
fi

if [ ! -t 0 ]; then echo "Run this in a Terminal window (it needs a hidden prompt), not through a '!' command."; exit 2; fi
printf "Confirm project %s and secret %s — type yes: " "$PROJECT_ID" "$SECRET"; read -r OK; [ "$OK" = yes ] || { echo "Stopped."; exit 1; }
printf "Paste the new TypeSafe key (nothing will show), then press Return: "
IFS= read -rs KEY; echo
[ -n "$KEY" ] || { echo "No key entered — nothing changed."; exit 1; }

if $DRY; then
    echo "DRY-RUN: would $($EXISTS && echo 'add a version to' || echo 'create') ${SECRET} and bind ${READER#serviceAccount:}"
    unset KEY; exit 0
fi
if $EXISTS; then
    NEW=$(printf %s "$KEY" | gcloud secrets versions add "$SECRET" --project="$PROJECT_ID" --data-file=- --format="value(name.basename())")
else
    printf %s "$KEY" | gcloud secrets create "$SECRET" --project="$PROJECT_ID" --replication-policy=automatic \
        --labels="purpose=system-one,env=${ENV_LABEL},vendor=typesafe" --data-file=- >/dev/null
    NEW=1
fi
unset KEY
[ -n "$NEW" ] || { echo "Could not confirm the new version number — check: gcloud secrets versions list ${SECRET}" >&2; exit 1; }
echo "Added version ${NEW} (now served as 'latest'). Older versions stay enabled until you run --retire."

if gcloud iam service-accounts describe "${READER#serviceAccount:}" --project="$PROJECT_ID" >/dev/null 2>&1; then
    gcloud secrets add-iam-policy-binding "$SECRET" --project="$PROJECT_ID" --member="$READER" \
        --role=roles/secretmanager.secretAccessor >/dev/null
else
    echo "NOTE: ${READER#serviceAccount:} does not exist yet — no reader granted (eval: run scripts/setup-eval-identities.sh --apply)."
fi
check_readers
if [ "$ENV_LABEL" = prod ]; then
    echo "Next: redeploy the gateway (bash scripts/build-deploy-gateway.sh), check [SYSTEM1] source=system_one in the logs,"
    echo "      then: bash scripts/rotate-typesafe-key.sh prod --retire"
else
    echo "Next: run an eval trial, then: bash scripts/rotate-typesafe-key.sh eval --retire"
fi
