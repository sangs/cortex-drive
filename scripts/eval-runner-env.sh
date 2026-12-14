#!/bin/bash
# Shared names for the evaluation-runner scripts (setup-eval-identities.sh, deploy-eval-runner.sh, approve-eval-run.sh,
# check-eval-bindings.sh). Source after scripts/cloud-env.sh. All values come from scripts/eval_runner_resources.json
# (one list, two readers: these scripts and generate_runtime_inventory.py). No cloud call; no secret read.
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?run: source scripts/cloud-env.sh}" "${REPO:?run: source scripts/cloud-env.sh}"
_EVAL_RES="${REPO}/scripts/eval_runner_resources.json"
_eval_get() { node -e 'const r=require(process.argv[1]);const v=process.argv[2].split(".").reduce((a,k)=>a[k],r);console.log(Array.isArray(v)?v.join(" "):v)' "${_EVAL_RES}" "$1"; }
EVAL_JOB="$(_eval_get job)"
AGENT_SA="$(_eval_get agent_sa)@${PROJECT_ID}.iam.gserviceaccount.com"
EVAL_SA="$(_eval_get eval_sa)@${PROJECT_ID}.iam.gserviceaccount.com"
EVAL_ROLE_ID="$(_eval_get job_runner_role.id)"
EVAL_ROLE_TITLE="$(_eval_get job_runner_role.title)"
EVAL_ROLE_PERMISSIONS="$(_eval_get job_runner_role.permissions | tr ' ' ',')"
EVAL_ROLE="projects/${PROJECT_ID}/roles/${EVAL_ROLE_ID}"
AGENT_PROJECT_ROLES="$(_eval_get agent_project_roles)"
EVAL_JOB_ROLES="$(_eval_get eval_job_roles)"
EVAL_SECRETS="$(_eval_get eval_secrets)"
DENY_POLICY_ID="$(_eval_get deny_policy.id)"
DENY_POLICY_NAME="$(_eval_get deny_policy.display_name)"
APPROVAL_HOURS="$(_eval_get approval_window_hours)"
TASK_TIMEOUT="$(_eval_get task_timeout_seconds)"
EVAL_MEMORY="$(_eval_get memory)"
EVAL_IMAGE_NAME="$(_eval_get image_name)"
EVAL_PRESETS_JSON="${REPO}/cortex-gateway/config/eval_presets.json"

# Dry run unless --apply is among the arguments. run: print the command; run it only with --apply.
APPLY=0; for _a in "$@"; do [ "${_a}" = "--apply" ] && APPLY=1; done
if [ -z "${EVAL_QUIET:-}" ]; then
    if [ "${APPLY}" = 1 ]; then echo "MODE: APPLY (changes Google Cloud)"; else echo "MODE: DRY RUN (nothing is changed; pass --apply to run the commands below)"; fi
fi
run() { printf '+'; printf ' %q' "$@"; printf '\n'; if [ "${APPLY}" = 1 ]; then "$@"; fi; }
