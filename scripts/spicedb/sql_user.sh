#!/bin/bash
# Create or update the SpiceDB database user through the Cloud SQL Admin API (sourced by provision.sh). The password is NEVER an argument
# (gcloud sql users create --password puts it in argv and in ~/.config/gcloud/logs): the bearer token goes in a curl config on a descriptor
# (-K <(...)), the JSON body on another (--data-binary @<(...)); printf is a builtin, so nothing reaches an argv. SpiceDB has no GCP IAM
# database auth, so a password it is. The returned operation is polled to DONE; any error aborts.
# sql_user_apply <insert|update> <password>
sql_user_apply() {
    local verb="$1" pw="$2" token url method op status i err out
    need_python
    token="$(gcloud auth print-access-token)" || die "could not get an access token"
    local base="${SQL_ADMIN_API}/projects/${PROJECT_ID}/instances/${SPICEDB_SQL_INSTANCE}"
    if [ "$verb" = insert ]; then url="${base}/users"; method=POST; else url="${base}/users?name=${SPICEDB_DB_USER}"; method=PUT; fi
    _curl() {   # <method> <url> [body-from-stdin-descriptor]
        if [ "$1" = GET ]; then
            curl -sS --fail-with-body -X GET -K <(printf 'header = "Authorization: Bearer %s"\n' "$token") "$2"
        else
            curl -sS --fail-with-body -X "$1" -K <(printf 'header = "Authorization: Bearer %s"\n' "$token") -H 'Content-Type: application/json' \
                --data-binary @<(printf '{"name":"%s","password":"%s"}' "$SPICEDB_DB_USER" "$pw") "$2"
        fi
    }
    out="$(_curl "$method" "$url")" || { echo "$out" >&2; die "Cloud SQL Admin API users.${verb} failed"; }
    op="$("$SPICEDB_PY" -c 'import json,sys; print(json.load(sys.stdin)["name"])' <<<"$out")" || die "unexpected users.${verb} response"
    for ((i = 0; i < SPICEDB_SQL_OP_POLL_MAX; i++)); do
        out="$(_curl GET "${SQL_ADMIN_API}/projects/${PROJECT_ID}/operations/${op}")" || { echo "$out" >&2; die "polling operation ${op} failed"; }
        status="$("$SPICEDB_PY" -c 'import json,sys; d=json.load(sys.stdin); print(d.get("status",""))' <<<"$out")"
        if [ "$status" = DONE ]; then
            err="$("$SPICEDB_PY" -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps(d.get("error","")) if d.get("error") else "")' <<<"$out")"
            [ -z "$err" ] || die "Cloud SQL operation ${op} finished with an error: ${err}"
            echo "✓ users.${verb} ${SPICEDB_DB_USER}: operation ${op} DONE"
            return 0
        fi
        sleep "$SPICEDB_SQL_OP_POLL_S"
    done
    die "Cloud SQL operation ${op} did not finish after ${SPICEDB_SQL_OP_POLL_MAX} polls"
}
