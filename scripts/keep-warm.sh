#!/bin/bash
# Keep Cortex-Drive warm (e.g. a demo day) without redeploying, then return to scale-to-zero.
# Design: documents/architecture/finops-runtime-controls-design-2026-12-10.md §4 (D-39 follow-up, owner 2026-12-10).
#
#   source scripts/cloud-env.sh
#   bash scripts/keep-warm.sh status                 show each service's service-level and revision minimums
#   bash scripts/keep-warm.sh on  [--apply]          service-level minimum 1 on every service in WARM_SERVICES
#   bash scripts/keep-warm.sh off [--apply]          remove the service-level minimum (back to each revision's setting)
# Without --apply it prints what it would change. Order does not matter (services are independent); the script goes
# back-to-front along the request path (Permify, Bento, MCP, gateway, UI) so the gateway warms last.
#
# Uses Cloud Run's SERVICE-level minimum (`--min`): it applies to whichever revision is serving and changes without a
# new revision. A redeploy does not reset it; `off` does. The revision-level minimum from the deploy scripts
# (SERVICE_MIN_INSTANCES / MCP_MIN_INSTANCES in cloud-env.sh) is unchanged.
# Cost while on: about one idle instance per service (see the runtime inventory for sizes).
set -euo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}"
# One service list for keep-warm and image retention: scripts/config/cloud-run-services.conf (WARM_SERVICES overrides).
WARM_SERVICES="${WARM_SERVICES:-$(grep -v '^[[:space:]]*#' "$(dirname "$0")/config/cloud-run-services.conf" | grep -v '^[[:space:]]*$' | tr '\n' ' ')}"
[ -n "${WARM_SERVICES// /}" ] || { echo "no services configured" >&2; exit 1; }
ACTION="${1:-status}"; APPLY=0; [ "${2:-}" = "--apply" ] && APPLY=1

show() {
    for s in ${WARM_SERVICES}; do
        gcloud run services describe "$s" --region "$REGION" --project "$PROJECT_ID" --format=json | python3 -c "
import json, sys
d = json.load(sys.stdin)
svc = (d.get('metadata', {}).get('annotations', {}) or {}).get('run.googleapis.com/minScale', 'none')
rev = (d['spec']['template']['metadata'].get('annotations', {}) or {}).get('autoscaling.knative.dev/minScale', '0')
serving = ', '.join(t['revisionName'] for t in d['status'].get('traffic', []) if t.get('percent'))
print(f'{d[\"metadata\"][\"name\"]:16} service-level min: {svc:5} revision min: {rev:3} serving: {serving}')"
    done
}

case "$ACTION" in
    status) show ;;
    on|off)
        VALUE=$([ "$ACTION" = on ] && echo 1 || echo default)
        for s in ${WARM_SERVICES}; do
            if [ "$APPLY" = 1 ]; then
                gcloud run services update "$s" --region "$REGION" --project "$PROJECT_ID" --min="$VALUE" --quiet >/dev/null
                echo "[KEEP-WARM] $s service-level min → $VALUE"
            else
                echo "[KEEP-WARM] would set $s service-level min → $VALUE (dry run; add --apply)"
            fi
        done
        if [ "$APPLY" = 1 ]; then show; fi ;;
    *) echo "usage: keep-warm.sh status | on [--apply] | off [--apply]" >&2; exit 2 ;;
esac
