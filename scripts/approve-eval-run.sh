#!/bin/bash
# Single-use approval of ONE paid evaluation run (design documents/architecture/eval-runner-job-design-2026-12-14.md, Revision 2
# item 2, review 2 B6). Run by the OWNER in their own terminal. DRY RUN unless --apply.
#
#   source scripts/cloud-env.sh
#   bash scripts/approve-eval-run.sh [--apply] [--yes]
#
# Grants the custom role cortexEvalJobRunner on the single job to claude-agent@ with an IAM Condition that expires in
# APPROVAL_HOURS (policy version 3), so the agent may START that job (and only that: no overrides, no update) until the
# first execution appears or the window ends. Then it waits for that execution to finish and removes the binding. The
# removal runs in a trap, so it happens on failure, Ctrl-C and timeout too. The binding is also removed the moment the
# first execution starts (single use); the trap removal is then a no-op.
# Refuses to run as the agent (impersonation configured): approval is the owner's act.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/eval-runner-env.sh"
ASSUME_YES=0; for a in "$@"; do [ "${a}" = "--yes" ] && ASSUME_YES=1; done

IMPERSONATING="$(gcloud config get-value auth/impersonate_service_account 2>/dev/null || true)"
ACCOUNT="$(gcloud config get-value account 2>/dev/null || true)"
if [ -n "${IMPERSONATING}" ] || [[ "${ACCOUNT}" == *"${AGENT_SA}"* ]]; then
    echo "Refusing: gcloud is impersonating/using ${IMPERSONATING:-${ACCOUNT}}. Approval is the owner's act: run in the owner's own terminal." >&2; exit 1
fi

JOB_DESC="gcloud run jobs describe ${EVAL_JOB} --region ${REGION} --project ${PROJECT_ID}"
if [ "${APPLY}" = 1 ]; then
    JOB_JSON="$(${JOB_DESC} --format=json)" || { echo "cannot describe ${EVAL_JOB} (not deployed?)" >&2; exit 1; }
    PRESET="$(printf '%s' "${JOB_JSON}" | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));const c=j.spec.template.spec.template.spec.containers[0];console.log(((c.env||[]).find(e=>e.name==="EVAL_PRESET")||{}).value||"")')"
    IMAGE="$(printf '%s' "${JOB_JSON}" | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(j.spec.template.spec.template.spec.containers[0].image)')"
    [ -n "${PRESET}" ] || { echo "cannot read EVAL_PRESET of ${EVAL_JOB} (not deployed?)" >&2; exit 1; }
    COST="$(node -e 'console.log(require(process.argv[1]).presets[process.argv[2]].max_cost_usd)' "${EVAL_PRESETS_JSON}" "${PRESET}")"
    echo "About to approve ONE run of preset '${PRESET}' (cost ceiling USD ${COST}), image ${IMAGE##*/}, window ${APPROVAL_HOURS} h, for ${AGENT_SA}."
    if [ "${ASSUME_YES}" != 1 ]; then read -r -p "Type the preset name to approve: " ANSWER; [ "${ANSWER}" = "${PRESET}" ] || { echo "not approved"; exit 1; }; fi
else
    PRESET="the-deployed-preset"
fi

expiry() { date -u -v+"${APPROVAL_HOURS}"H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "+${APPROVAL_HOURS} hours" +%Y-%m-%dT%H:%M:%SZ; }
EXPIRES="$(expiry)"
TITLE="eval-approval-$(date -u +%Y%m%dT%H%M%SZ)"
CONDITION="expression=request.time < timestamp(\"${EXPIRES}\"),title=${TITLE},description=Single-use approval for ${PRESET} (owner)"
BINDING=(--region "${REGION}" --project "${PROJECT_ID}" --member "serviceAccount:${AGENT_SA}" --role "${EVAL_ROLE}")

BOUND=0
remove_binding() {
    if [ "${BOUND}" = 1 ] || [ "${APPLY}" != 1 ]; then
        run gcloud run jobs remove-iam-policy-binding "${EVAL_JOB}" "${BINDING[@]}" --condition "${CONDITION}" || echo "WARNING: removal failed; run scripts/check-eval-bindings.sh and remove by hand" >&2
        BOUND=0
    fi
}
trap 'remove_binding' EXIT INT TERM

list_executions() { gcloud run jobs executions list --job "${EVAL_JOB}" --region "${REGION}" --project "${PROJECT_ID}" --format='value(metadata.name)' 2>/dev/null | sort; }

echo "=== baseline executions, then grant (expires ${EXPIRES})"
if [ "${APPLY}" = 1 ]; then BEFORE="$(list_executions)"; else echo "+ gcloud run jobs executions list --job ${EVAL_JOB} --region ${REGION} --project ${PROJECT_ID} --format=value(metadata.name)   # baseline"; BEFORE=""; fi
run gcloud run jobs add-iam-policy-binding "${EVAL_JOB}" "${BINDING[@]}" --condition "${CONDITION}"
[ "${APPLY}" = 1 ] && BOUND=1

if [ "${APPLY}" != 1 ]; then
    echo "=== then (apply only): poll every 5 s until a new execution of ${EVAL_JOB} appears or ${EXPIRES};"
    echo "    remove the binding at once (single use), wait for that execution to finish, print its result:"
    echo "+ gcloud run jobs executions describe <new execution> --region ${REGION} --project ${PROJECT_ID} --format='value(status.succeededCount,status.failedCount)'"
    echo "=== trap on exit: remove the binding even on failure"
    exit 0
fi

echo "Approved. Tell the agent to start the job:  gcloud run jobs execute ${EVAL_JOB} --region ${REGION} --project ${PROJECT_ID}  (no --args, no --update-env-vars)"
DEADLINE=$(( $(date +%s) + APPROVAL_HOURS * 3600 ))
NEW=""
while [ "$(date +%s)" -lt "${DEADLINE}" ]; do
    NEW="$(comm -13 <(printf '%s\n' "${BEFORE}") <(list_executions) | head -1)"
    [ -n "${NEW}" ] && break
    sleep 5
done
remove_binding
if [ -z "${NEW}" ]; then echo "Window ended with no execution started; approval removed (unused)." >&2; exit 3; fi
echo "Execution ${NEW} started; approval removed. Waiting for it to finish..."
while :; do
    read -r DONE OK FAILED < <(gcloud run jobs executions describe "${NEW}" --region "${REGION}" --project "${PROJECT_ID}" \
        --format='value(status.completionTime,status.succeededCount,status.failedCount)' | tr '\t' ' ' | awk '{print ($1==""?"-":$1), ($2==""?0:$2), ($3==""?0:$3)}')
    [ "${DONE}" != "-" ] && break
    sleep 20
done
echo "Execution ${NEW}: succeeded=${OK} failed=${FAILED}. Results: Cloud Logging, jsonPayload.tag=\"EVAL\" AND labels.\"run.googleapis.com/execution_name\"=\"${NEW}\""
[ "${FAILED}" = 0 ] || exit 1
