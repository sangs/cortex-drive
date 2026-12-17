#!/bin/bash
# Cloud SQL connection budget (S2-32), shared by every deploy script that adds or resizes a Cloud SQL client. Source it, then
#   check_cloud_sql_budget                  # prints the formula, checks every scenario and the LIVE max instances, aborts when over
#   cloud_sql_client_max <name>             # the max instances to deploy a service with (from scripts/config/cloud-sql-clients.conf)
# The registry is scripts/config/cloud-sql-clients.conf (override with CLOUD_SQL_CLIENTS_CONF for tests). Needs die(), gc_try() (gcloud_probe.sh),
# PROJECT_ID and REGION. CSQ_DEPLOYING=<client> names what is being deployed or run now; only ITS scenarios can abort the deploy (empty = every scenario is checked).
# CSQ_SKIP_LIVE=1 skips reading the live max-instances (tests only).
#
# Scenarios (every number is connections; budget = the registry's 'budget'):
#   after-state   the deploying client at its registry value + every OTHER client at max(live, registry); a service that is not deployed holds 0.
#   rollout <svc> after-state + that service's own per-instance connections x its max (old and new revisions overlap while it rolls out).
#   migrate <job> after-state + that job's connections (one manual job at a time).
# "Never worse" rule: a scenario over budget still passes, with a WARNING, when the after-state is LOWER than the live total today (this deploy
# lowers usage, so two clients that both sit above their registry value cannot block each other); a deploy that raises usage aborts.
CSQ_CONF="${CLOUD_SQL_CLIENTS_CONF:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../config/cloud-sql-clients.conf}"
_csq_rows() { grep -E '^(client|instance|budget) ' "$CSQ_CONF"; }
cloud_sql_instance() { _csq_rows | awk '$1=="instance"{print $2}'; }
cloud_sql_client_max() { _csq_rows | awk -v n="$1" '$1=="client" && $3==n {print $4; f=1} END{exit !f}' || die "no client '$1' in ${CSQ_CONF}"; }
cloud_sql_client_connections() { _csq_rows | awk -v n="$1" '$1=="client" && $3==n {print $5; f=1} END{exit !f}' || die "no client '$1' in ${CSQ_CONF}"; }

_csq_max() { [ "$1" -gt "$2" ] && echo "$1" || echo "$2"; }

check_cloud_sql_budget() {
    local budget class name max cn rest live i=0 n
    budget="$(_csq_rows | awk '$1=="budget"{print $2}')"
    [[ "$budget" =~ ^[0-9]+$ ]] || die "ABORTING: ${CSQ_CONF} needs a numeric 'budget'."
    local -a N=() C=() M=() K=() L=()
    while read -r _ class name max cn rest; do
        [[ "$max" =~ ^[0-9]+$ && "$cn" =~ ^[0-9]+$ ]] || die "ABORTING: bad client row for ${name} in ${CSQ_CONF}."
        case "$class" in service|scheduled|manual) ;; *) die "ABORTING: unknown client class '${class}' for ${name} in ${CSQ_CONF}." ;; esac
        live="$max"   # jobs: the registry value is the only knowledge
        if [ "$class" = service ] && [ -z "${CSQ_SKIP_LIVE:-}" ]; then
            if gc_try gcloud run services describe "$name" --region "$REGION" --project "$PROJECT_ID" \
                --format='value(spec.template.metadata.annotations."autoscaling.knative.dev/maxScale")'; then
                live="$GC_OUT"
                [[ "$live" =~ ^[0-9]+$ ]] || die "ABORTING: ${name} has no readable max-instances setting (unlimited counts as over budget). Deploy it with ${max}."
            else live=-1; fi   # not deployed: holds no connections
        fi
        N[i]="$name"; C[i]="$class"; M[i]="$max"; K[i]="$cn"; L[i]="$live"; i=$((i + 1))
    done < <(_csq_rows | awk '$1=="client"')
    local count=$i steady=0 live_now=0 formula=""
    for ((i = 0; i < count; i++)); do
        [ "${C[i]}" = manual ] && continue
        steady=$((steady + M[i] * K[i])); formula+="${N[i]} ${M[i]}x${K[i]} + "
        [ "${L[i]}" -ge 0 ] && live_now=$((live_now + L[i] * K[i]))
    done
    # after-state with <deploying> at its registry value
    _csq_after() {
        local d="$1" t=0 j v
        for ((j = 0; j < count; j++)); do
            [ "${C[j]}" = manual ] && continue
            if [ "${N[j]}" = "$d" ]; then v="${M[j]}"
            elif [ "${L[j]}" -lt 0 ]; then v=0
            else v="$(_csq_max "${L[j]}" "${M[j]}")"; fi
            t=$((t + v * K[j]))
        done
        echo "$t"
    }
    local over_list="" fails=() warns=() label total after rel
    for ((i = 0; i < count; i++)); do [ "${C[i]}" = service ] && [ "${L[i]}" -gt "${M[i]}" ] && over_list+="${N[i]} "; done
    echo "Cloud SQL budget (${CSQ_CONF##*/}): registry steady = ${formula% + } = ${steady}; live now = ${live_now}; budget ${budget}; checking: ${CSQ_DEPLOYING:-everything}."
    _csq_eval() {   # <label> <total> <after-state total> <relevant 0|1>
        local label="$1" total="$2" aft="$3" relevant="$4" mark=ok
        if [ "$total" -gt "$budget" ]; then
            if [ "$relevant" != 1 ]; then mark="over (not this deploy's scenario)"
            elif [ "$aft" -lt "$live_now" ]; then mark="over, TRANSITION"; warns+=("${label}")
            else mark="OVER"; fails+=("${label} = ${total}"); fi
        fi
        echo "  ${label} = ${total}  [${mark}]"
    }
    after="$(_csq_after "${CSQ_DEPLOYING:-}")"
    _csq_eval "after-state" "$after" "$after" 1
    for ((i = 0; i < count; i++)); do
        rel=0; [ -z "${CSQ_DEPLOYING:-}" ] || [ "${CSQ_DEPLOYING:-}" = "${N[i]}" ] && rel=1
        case "${C[i]}" in
            service) a2="$(_csq_after "${N[i]}")"; total=$((a2 + M[i] * K[i]))
                _csq_eval "rollout ${N[i]}: ${a2} + ${K[i]}x${M[i]}" "$total" "$a2" "$rel" ;;
            manual) total=$((after + M[i] * K[i]))
                _csq_eval "migrate ${N[i]}: ${after} + ${K[i]}x${M[i]}" "$total" "$after" 1 ;;
        esac
    done
    if [ "${#fails[@]}" -gt 0 ]; then
        printf '  %s\n' "${fails[@]}" >&2
        die "ABORTING: over the Cloud SQL budget of ${budget} and this deploy does not lower usage. Lower a client's max instances (or the maintenance concurrency) in ${CSQ_CONF}, or raise 'budget' with the bigger tier (D-71)."
    fi
    if [ "${#warns[@]}" -gt 0 ]; then
        echo "WARNING: transition: still over budget until ${over_list:-the clients above} are redeployed from the registry." >&2
    else
        echo "✓ Cloud SQL budget: every checked scenario <= ${budget}."
    fi
}
