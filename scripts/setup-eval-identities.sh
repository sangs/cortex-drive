#!/bin/bash
# Identities and permissions for the paid-evaluation runner (design documents/architecture/eval-runner-job-design-2026-12-14.md,
# revision 2 + review 2 B2-B3). DRY RUN unless --apply: prints the exact gcloud commands.
#
#   source scripts/cloud-env.sh && bash scripts/setup-eval-identities.sh [--impersonator <owner email>] [--apply]
#
# Creates:
#  - claude-agent@  the identity the agent uses for evaluation work (viewer roles only; no secrets, no actAs, no build/push, no job update).
#  - cortex-eval@   the job's identity; the ONLY reader of TYPESAFE_API_KEY_EVAL and OPENAI_API_KEY_EVAL (per-secret grants).
#  - custom role cortexEvalJobRunner (run.jobs.run + get/list; NOT runWithOverrides), later bound per run by approve-eval-run.sh.
#  - IAM deny policy on the project for claude-agent@ (secret access, token minting, actAs, Cloud Build, Artifact Registry writes, job changes).
# Secrets are never read here (describe = metadata only). Names and lists: scripts/eval_runner_resources.json.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/eval-runner-env.sh"

IMPERSONATOR=""
while [ $# -gt 0 ]; do case "$1" in --impersonator) IMPERSONATOR="${2:?--impersonator needs an email}"; shift 2;; *) shift;; esac; done
SECRETS_PRESENT=""

echo "=== 1. service accounts"
for sa in "${AGENT_SA}" "${EVAL_SA}"; do
    name="${sa%%@*}"
    if [ "${APPLY}" = 1 ] && gcloud iam service-accounts describe "${sa}" --project "${PROJECT_ID}" >/dev/null 2>&1; then echo "exists: ${sa}"; continue; fi
    run gcloud iam service-accounts create "${name}" --project "${PROJECT_ID}" --display-name "Cortex evaluation runner (${name})"
done

echo "=== 2. custom role ${EVAL_ROLE_ID} (no run.jobs.runWithOverrides: argument/env overrides stay impossible for the agent)"
if [ "${APPLY}" = 1 ] && gcloud iam roles describe "${EVAL_ROLE_ID}" --project "${PROJECT_ID}" >/dev/null 2>&1; then
    run gcloud iam roles update "${EVAL_ROLE_ID}" --project "${PROJECT_ID}" --title "${EVAL_ROLE_TITLE}" --permissions "${EVAL_ROLE_PERMISSIONS}" --stage GA
else
    run gcloud iam roles create "${EVAL_ROLE_ID}" --project "${PROJECT_ID}" --title "${EVAL_ROLE_TITLE}" --permissions "${EVAL_ROLE_PERMISSIONS}" --stage GA
fi

echo "=== 3. claude-agent@ project roles (read only)"
for role in ${AGENT_PROJECT_ROLES}; do
    run gcloud projects add-iam-policy-binding "${PROJECT_ID}" --member "serviceAccount:${AGENT_SA}" --role "${role}" --condition None --quiet
done
if [ -n "${IMPERSONATOR}" ]; then
    echo "--- the owner's login may impersonate claude-agent@ (R3-Q1 (b): separation is policy, not enforced, while the owner's own login is on the machine)"
    run gcloud iam service-accounts add-iam-policy-binding "${AGENT_SA}" --project "${PROJECT_ID}" --member "user:${IMPERSONATOR}" --role roles/iam.serviceAccountTokenCreator
else
    echo "NOTE: pass --impersonator <owner email> to let the owner's login impersonate claude-agent@ (roles/iam.serviceAccountTokenCreator on that account only)."
fi

echo "=== 4. cortex-eval@ reads ONLY the eval secrets (per-secret grants, never project-wide)"
for secret in ${EVAL_SECRETS}; do
    if gcloud secrets describe "${secret}" --project "${PROJECT_ID}" >/dev/null 2>&1; then   # metadata only
        run gcloud secrets add-iam-policy-binding "${secret}" --project "${PROJECT_ID}" --member "serviceAccount:${EVAL_SA}" --role roles/secretmanager.secretAccessor
    else
        echo "SKIP ${secret}: the secret does not exist (yet). Create it first (owner: for OPENAI_API_KEY_EVAL use a dedicated OpenAI key with a spend limit), then re-run this script."
    fi
done

echo "=== 5. IAM deny policy ${DENY_POLICY_ID} on the project for claude-agent@ (deny wins over any allow, incl. a later accidental grant)"
POLICY_FILE="$(mktemp "${TMPDIR:-/tmp}/eval-deny-policy.XXXXXX")"
trap 'rm -f "${POLICY_FILE}"' EXIT
node -e '
const r = require(process.argv[1]); const [project, sa, out] = process.argv.slice(2);
const policy = { displayName: r.deny_policy.display_name, rules: [{ denyRule: {
  deniedPrincipals: [`principal://iam.googleapis.com/projects/-/serviceAccounts/${sa}`],
  deniedPermissions: r.deny_policy.denied_permissions } }] };
require("fs").writeFileSync(out, JSON.stringify(policy, null, 2));' "${_EVAL_RES}" "${PROJECT_ID}" "${AGENT_SA}" "${POLICY_FILE}"
echo "--- policy file ${POLICY_FILE}:"; cat "${POLICY_FILE}"; echo
ATTACH="cloudresourcemanager.googleapis.com/projects/${PROJECT_ID}"
if [ "${APPLY}" = 1 ] && gcloud iam policies get "${DENY_POLICY_ID}" --attachment-point "${ATTACH}" --kind denypolicies >/dev/null 2>&1; then
    run gcloud iam policies update "${DENY_POLICY_ID}" --attachment-point "${ATTACH}" --kind denypolicies --policy-file "${POLICY_FILE}"
else
    run gcloud iam policies create "${DENY_POLICY_ID}" --attachment-point "${ATTACH}" --kind denypolicies --policy-file "${POLICY_FILE}"
fi

cat <<NOTES

=== Manual notes (owner)
 - Creating a deny policy needs roles/iam.denyAdmin for the person running this script.
 - Every permission in the deny policy was checked against the supported list (docs.cloud.google.com/iam/docs/deny-permissions-support, 2026-12-14); a name not supported would make 'policies create' fail loudly.
 - Not covered by a deny rule (document, do not rely on): the owner's own login (R3-Q1 (b): while it is on the machine the agent could use it); log reading is project-wide (roles/logging.viewer).
 - The job's own access to the Cloud Run API (digest check) is granted per job by deploy-eval-runner.sh.
 - Next: deploy-eval-runner.sh <image@sha256:digest> <preset> (owner), then approve-eval-run.sh per run.
NOTES
