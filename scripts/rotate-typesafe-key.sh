#!/usr/bin/env bash
# Create or rotate a TypeSafe (Jev) API key in Secret Manager — run by the OWNER in their own Terminal window.
#
#   bash scripts/rotate-typesafe-key.sh prod   # TYPESAFE_API_KEY       (gateway, System One; D-59 / B1, B3, B5)
#   bash scripts/rotate-typesafe-key.sh eval   # TYPESAFE_API_KEY_EVAL  (offline evaluation; D-2)
#
# Why a script: TypeSafe keys are static bearer keys that the owner sets to expire (30 days), so they are rotated
# often (accounts-and-credentials-register.md A11/A11b; runbook typesafe-jev-eval-key-runbook-2026-12-04.md).
# Steps: 1) create a new key in the TypeSafe console; 2) run this script and paste it at the hidden prompt;
# 3) for prod, redeploy the gateway (env-mounted secrets are read at instance start): bash scripts/build-deploy-gateway.sh
# 4) check calls work ([SYSTEM1] decisions with source=system_one in the gateway logs); 5) delete the old key in the
# TypeSafe console. The script disables (never destroys) older secret versions, so a rollback is one
# `gcloud secrets versions enable`.
#
# The key is read hidden (read -s), never echoed, never written to disk or shell history, and cleared at the end.
# Claude never runs this script and never reads the value (runbook rule).
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-cortex-drive-496915}"
case "${1:-}" in
  prod) SECRET=TYPESAFE_API_KEY;      ENV_LABEL=prod; READER="serviceAccount:${GATEWAY_SA:-cortex-gateway@${PROJECT_ID}.iam.gserviceaccount.com}" ;;   # same name as scripts/cloud-env.sh GATEWAY_SA
  eval) SECRET=TYPESAFE_API_KEY_EVAL; ENV_LABEL=eval; READER="" ;;   # readers managed by the eval runner setup (setup-eval-identities.sh)
  *) echo "usage: bash scripts/rotate-typesafe-key.sh prod|eval"; exit 2 ;;
esac

if [ ! -t 0 ]; then
  echo "Run this in a Terminal window (it needs a hidden prompt), not through a '!' command."; exit 2
fi

if gcloud secrets describe "$SECRET" --project="$PROJECT_ID" >/dev/null 2>&1; then MODE=rotate; else MODE=create; fi
echo "${SECRET}: ${MODE}"
printf "Paste the new TypeSafe key (nothing will show), then press Return: "
IFS= read -rs KEY; echo
[ -n "$KEY" ] || { echo "No key entered — nothing changed."; exit 1; }

if [ "$MODE" = create ]; then
  printf %s "$KEY" | gcloud secrets create "$SECRET" --project="$PROJECT_ID" --replication-policy=automatic \
    --labels="purpose=system-one,env=${ENV_LABEL},vendor=typesafe" --data-file=- >/dev/null
else
  printf %s "$KEY" | gcloud secrets versions add "$SECRET" --project="$PROJECT_ID" --data-file=- >/dev/null
fi
unset KEY

NEW=$(gcloud secrets versions list "$SECRET" --project="$PROJECT_ID" --filter="state=ENABLED" \
        --sort-by=~createTime --limit=1 --format="value(name.basename())")
echo "New version: ${NEW}"
# Disable every other enabled version (the old key stops being served; destroy is a separate, manual step).
for v in $(gcloud secrets versions list "$SECRET" --project="$PROJECT_ID" --filter="state=ENABLED" --format="value(name.basename())"); do
  [ "$v" = "$NEW" ] && continue
  gcloud secrets versions disable "$v" --secret="$SECRET" --project="$PROJECT_ID" >/dev/null && echo "Disabled old version ${v}"
done

if [ -n "$READER" ]; then
  gcloud secrets add-iam-policy-binding "$SECRET" --project="$PROJECT_ID" --member="$READER" \
    --role=roles/secretmanager.secretAccessor >/dev/null
  echo "Reader: ${READER#serviceAccount:} only."
fi

echo "Next: $( [ "$ENV_LABEL" = prod ] && echo 'redeploy the gateway (bash scripts/build-deploy-gateway.sh), check [SYSTEM1] logs, ' )delete the old key in the TypeSafe console."
echo "Key expires in TypeSafe after the period you set (30 days): rotate again before then."
