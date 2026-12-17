#!/bin/bash
# Cloud SQL connection budget (S2-32), shared by every deploy script that adds or resizes a Cloud SQL client. Source it, then
#   check_cloud_sql_budget                  # prints the formula, checks every scenario and the LIVE max instances, aborts when over
#   cloud_sql_client_max <name>             # the max instances to deploy a service with (from scripts/config/cloud-sql-clients.conf)
# The registry is scripts/config/cloud-sql-clients.conf (override with CLOUD_SQL_CLIENTS_CONF for tests). Needs die(), gc_try() (gcloud_probe.sh),
# PROJECT_ID and REGION. CSQ_DEPLOYING=<service> skips that service's live comparison (it is being redeployed from the registry). CSQ_SKIP_LIVE=1 skips the live max-instances comparison (tests only).
CSQ_CONF="${CLOUD_SQL_CLIENTS_CONF:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../config/cloud-sql-clients.conf}"
_csq_rows() { grep -E '^(client|instance|budget|rollout_headroom) ' "$CSQ_CONF"; }
cloud_sql_instance() { _csq_rows | awk '$1=="instance"{print $2}'; }
cloud_sql_client_max() { _csq_rows | awk -v n="$1" '$1=="client" && $3==n {print $4; f=1} END{exit !f}' || die "no client '$1' in ${CSQ_CONF}"; }
cloud_sql_client_connections() { _csq_rows | awk -v n="$1" '$1=="client" && $3==n {print $5; f=1} END{exit !f}' || die "no client '$1' in ${CSQ_CONF}"; }

check_cloud_sql_budget() {
    local budget headroom steady=0 class name max conns rest live n
    budget="$(_csq_rows | awk '$1=="budget"{print $2}')"; headroom="$(_csq_rows | awk '$1=="rollout_headroom"{print $2}')"
    [[ "$budget" =~ ^[0-9]+$ && "$headroom" =~ ^[0-9]+$ ]] || die "ABORTING: ${CSQ_CONF} needs numeric 'budget' and 'rollout_headroom'."
    local formula="" manual=()
    while read -r _ class name max conns rest; do
        [[ "$max" =~ ^[0-9]+$ && "$conns" =~ ^[0-9]+$ ]] || die "ABORTING: bad client row for ${name} in ${CSQ_CONF}."
        case "$class" in
            service|scheduled) steady=$((steady + max * conns)); formula+="${name} ${max}x${conns} + " ;;
            manual) manual+=("${name}:$((max * conns))") ;;
            *) die "ABORTING: unknown client class '${class}' for ${name} in ${CSQ_CONF}." ;;
        esac
        # Live check: a service may not run with more instances than the registry allows (fail closed: unreadable or unlimited is not a passing budget).
        if [ "$class" = service ] && [ -z "${CSQ_SKIP_LIVE:-}" ] && [ "$name" != "${CSQ_DEPLOYING:-}" ]; then   # the service being deployed now is about to be set from the registry
            if gc_try gcloud run services describe "$name" --region "$REGION" --project "$PROJECT_ID" \
                --format='value(spec.template.metadata.annotations."autoscaling.knative.dev/maxScale")'; then
                live="$GC_OUT"
                [[ "$live" =~ ^[0-9]+$ ]] || die "ABORTING: ${name} has no readable max-instances setting (unlimited counts as over budget). Deploy it with ${max}."
                [ "$live" -le "$max" ] || die "ABORTING: ${name} runs with max ${live} instances; the registry allows ${max}. Redeploy it from the registry first."
            fi   # not deployed yet: nothing live to compare
        fi
    done < <(_csq_rows | awk '$1=="client"')
    local deploy=$((steady + headroom)) worst=0 m
    echo "Cloud SQL budget (${CSQ_CONF##*/}): steady = ${formula% + } = ${steady}; deploy = steady + rollout headroom ${headroom} = ${deploy}; budget ${budget}."
    [ "$deploy" -le "$budget" ] || die "ABORTING: the deploy scenario (${deploy}) exceeds the budget (${budget}). Lower a client's max instances in ${CSQ_CONF}, or raise 'budget' with the bigger tier (D-71)."
    for m in "${manual[@]:-}"; do
        [ -n "$m" ] || continue
        n=$((steady + ${m#*:}))
        echo "  migrate scenario ${m%%:*}: steady ${steady} + ${m#*:} = ${n}"
        [ "$n" -le "$budget" ] || die "ABORTING: running ${m%%:*} would use ${n} connections, over the budget of ${budget}. Lower a client's max instances in ${CSQ_CONF}, or raise 'budget' with the bigger tier (D-71)."
    done
    echo "✓ Cloud SQL budget: every scenario <= ${budget}."
}
