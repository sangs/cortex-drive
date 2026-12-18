#!/bin/bash
# P1 provisioning of the SpiceDB cloud resources (design section 3; owner decision D-87: bash + gcloud, dry-run by default).
# Usage: source scripts/cloud-env.sh && bash scripts/spicedb/provision.sh [--dry-run | --apply | --exit-checks]
#   --dry-run  (default) checks what exists (read-only calls) and PRINTS every command it would run; changes nothing.
#   --apply    runs the missing steps, in order. Idempotent: an existing resource is skipped, so a re-run after a failure continues.
#              Refuses to start while the Cloud SQL budget guard fails (scripts/lib/cloud_sql_budget.sh; its one audited override applies).
#   --exit-checks  the three P1 exit checks against the live service (read-only): listed caller let in, unlisted identity refused 403 by Cloud Run IAM,
#              wrong preshared key refused by SpiceDB. Needs the deployed service (run step 3 first) and permission to impersonate the two identities.
# All names, roles and sizes come from scripts/config/spicedb.conf; the Cloud SQL instance from scripts/config/cloud-sql-clients.conf.
#
# SECURITY: run --apply ONLY from a single-user operator machine, never from shared CI or a shared host. The generated secrets live in this
# shell's memory for the duration of the run (piped to Secret Manager, never printed, never an argument, never on disk), and the run uses the
# operator's own gcloud credentials. The database password reaches Cloud SQL through the Admin API (scripts/spicedb/sql_user.sh), not through gcloud.
#
# RUN ORDER (a datastore not at head leaves SpiceDB NOT_SERVING, so migrate BEFORE the first deploy):
#   1. this script --apply                      service account, secrets, database, user, secret access
#   2. psql the SQL in scripts/spicedb/lockdown.sql (printed below; a person, once), then export SPICEDB_DB_LOCKDOWN_DONE=1
#   2b. this script --apply AGAIN               the migrate job (spicedb migrate head) at the pinned digest, through build-deploy-spicedb.sh --migrate-job
#   3. scripts/build-deploy-spicedb.sh          copies the image, runs `migrate head`, then deploys
#   4. this script --apply AGAIN                invoker bindings (they need the service)
#   5. this script --exit-checks                the IAM and preshared-key exit checks
# The alert policy of the service is DATA in scripts/alerts.json (applied by scripts/setup-alerts.sh); this script verifies it is there.
# The exact teardown commands are printed at the end.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sql_user.sh"

MODE="dry-run"
case "${1:-}" in
    ""|--dry-run) MODE="dry-run" ;;
    --apply) MODE="apply" ;;
    --exit-checks) MODE="exit-checks" ;;
    *) die "usage: provision.sh [--dry-run | --apply | --exit-checks]" ;;
esac
PROJ=(--project "$PROJECT_ID")

# --- P1 exit checks (read-only): IAM invoker and preshared key -------------------------------------------------------------------------------
# One read-only RPC (config SPICEDB_EXIT_PROBE_PATH) sent three ways. Tokens and the key stay in this shell's memory and travel to curl on a
# descriptor (-K <(...)), never an argument, never printed. Only the two DEDICATED probe accounts are impersonated (the listed probe and the denied probe,
# both created by this script with least privilege): Token Creator on a production identity would equal acting as it. Impersonating the probes needs
# roles/iam.serviceAccountTokenCreator for the operator on THOSE TWO: this script does NOT grant it (a grant is a person's decision). At the end it
# FAILS if the operator can still mint tokens as any production caller or the runtime identity.
exit_check_call() {   # <id token> <psk>  ->  "<http code> <grpc status or -> <grpc-message or ->"
    local hdr code gs msg
    hdr="$(curl -sS -o /dev/null -D - --http2 --max-time "$SPICEDB_EXIT_CURL_TIMEOUT_S" -X POST \
        -K <(printf 'header = "X-Serverless-Authorization: Bearer %s"\nheader = "Authorization: Bearer %s"\n' "$1" "$2") \
        -H 'content-type: application/grpc' -H 'te: trailers' --data-binary @<(printf '\0\0\0\0\0') "${EXIT_URL}${SPICEDB_EXIT_PROBE_PATH}")" \
        || die "the exit-check request to ${SPICEDB_SERVICE} failed (network, or the service is not ready)"
    code="$(printf '%s\n' "$hdr" | tr -d '\r' | awk 'toupper($1) ~ /^HTTP\// {c=$2} END {print c}')"
    gs="$(printf '%s\n' "$hdr" | tr -d '\r' | awk 'tolower($1)=="grpc-status:" {g=$2} END {print (g=="" ? "-" : g)}')"
    msg="$(printf '%s\n' "$hdr" | tr -d '\r' | awk 'tolower($1)=="grpc-message:" {sub(/^[^:]*:[ ]*/, ""); m=$0} END {print (m=="" ? "-" : m)}')"
    echo "${code:-?} ${gs} ${msg}"
}
# Who refused (verified live 2026-12-18): over gRPC, Google's front end returns a Cloud Run IAM refusal as HTTP 200 + grpc-status 7 with its
# "403 Forbidden" page in grpc-message (HTTP 403 for non-gRPC); SpiceDB refuses a wrong key with grpc-status 7 "invalid preshared key". A status
# code alone cannot tell the two apart, so each check matches the refusing component's message (patterns are data in spicedb.conf).
ec_code() { echo "${1%% *}"; }
ec_gs() { local r="${1#* }"; echo "${r%% *}"; }
ec_msg() { local r="${1#* }"; echo "${r#* }"; }
ec_is_iam_refusal() { [ "$(ec_code "$1")" = 403 ] || { [ "$(ec_code "$1")" = 200 ] && [ "$(ec_gs "$1")" = 7 ] && [[ "$(ec_msg "$1")" == *"${SPICEDB_EXIT_IAM_DENIED_TEXT}"* ]]; }; }
exit_check_token() {   # <sa id>
    gcloud auth print-identity-token --impersonate-service-account "$(sa_email "$1")" --audiences "$EXIT_URL" 2>/dev/null \
        || die "cannot mint an identity token as $(sa_email "$1"): the operator needs roles/iam.serviceAccountTokenCreator on this PROBE account for the check (grant it yourself, temporarily; this script does not)."
}
exit_checks() {
    local failed=0 psk tok_ok tok_bad r allowed errf rc
    case " ${SPICEDB_CALLER_SA_IDS} " in *" ${SPICEDB_EXIT_CALLER_SA_ID} "*) ;; *) die "SPICEDB_EXIT_CALLER_SA_ID ${SPICEDB_EXIT_CALLER_SA_ID} is not in SPICEDB_CALLER_SA_IDS";; esac
    case " ${SPICEDB_CALLER_SA_IDS} " in *" ${SPICEDB_EXIT_UNLISTED_SA_ID} "*) die "SPICEDB_EXIT_UNLISTED_SA_ID ${SPICEDB_EXIT_UNLISTED_SA_ID} is a listed caller: it cannot prove a refusal";; esac
    gc_try gcloud run services describe "$SPICEDB_SERVICE" --region "$REGION" "${PROJ[@]}" --format 'value(status.url)' \
        || die "service ${SPICEDB_SERVICE} does not exist: run scripts/build-deploy-spicedb.sh first"
    EXIT_URL="$GC_OUT"; [ -n "$EXIT_URL" ] || die "service ${SPICEDB_SERVICE} has no URL"
    psk="$(gcloud secrets versions access latest --secret "$SPICEDB_PSK_SECRET" "${PROJ[@]}")" || die "cannot read ${SPICEDB_PSK_SECRET}"
    tok_ok="$(exit_check_token "$SPICEDB_EXIT_CALLER_SA_ID")"
    tok_bad="$(exit_check_token "$SPICEDB_EXIT_UNLISTED_SA_ID")"
    allowed=" ${SPICEDB_EXIT_GRPC_OK} "
    r="$(exit_check_call "$tok_ok" "$psk")"
    if [ "$(ec_code "$r")" = 200 ] && [[ "$allowed" == *" $(ec_gs "$r") "* ]] && ! ec_is_iam_refusal "$r"; then echo "[PASS] listed caller ${SPICEDB_EXIT_CALLER_SA_ID} with the right key: HTTP 200, grpc-status $(ec_gs "$r")"
    else echo "[FAIL] listed caller ${SPICEDB_EXIT_CALLER_SA_ID} with the right key: expected HTTP 200 and grpc-status in (${SPICEDB_EXIT_GRPC_OK}), got HTTP $(ec_code "$r"), grpc-status $(ec_gs "$r"): $(ec_msg "$r" | cut -c1-120)"; failed=1; fi
    r="$(exit_check_call "$tok_bad" "$psk")"
    if ec_is_iam_refusal "$r"; then echo "[PASS] unlisted identity ${SPICEDB_EXIT_UNLISTED_SA_ID} is refused by Cloud Run IAM (Google front end: ${SPICEDB_EXIT_IAM_DENIED_TEXT})"
    else echo "[FAIL] unlisted identity ${SPICEDB_EXIT_UNLISTED_SA_ID}: expected the Cloud Run IAM refusal, got HTTP $(ec_code "$r"), grpc-status $(ec_gs "$r"): $(ec_msg "$r" | cut -c1-120)"; failed=1; fi
    r="$(exit_check_call "$tok_ok" "${SPICEDB_EXIT_WRONG_PSK_PREFIX}$(openssl rand -hex 8)")"
    if [ "$(ec_code "$r")" = 200 ] && [[ " ${SPICEDB_EXIT_GRPC_KEY_REFUSED} " == *" $(ec_gs "$r") "* ]] && [[ "$(ec_msg "$r")" == *"${SPICEDB_EXIT_KEY_REFUSED_TEXT}"* ]] && ! ec_is_iam_refusal "$r"; then
        echo "[PASS] a wrong preshared key is refused by SpiceDB: grpc-status $(ec_gs "$r") (${SPICEDB_EXIT_KEY_REFUSED_TEXT})"
    else echo "[FAIL] wrong preshared key: expected SpiceDB's refusal (${SPICEDB_EXIT_KEY_REFUSED_TEXT}), got HTTP $(ec_code "$r"), grpc-status $(ec_gs "$r"): $(ec_msg "$r" | cut -c1-120)"; failed=1; fi
    # Least privilege after the fact: the operator must NOT be able to act as a production identity (the test is the attempt itself, so a group or an inherited grant counts).
    for id in $SPICEDB_CALLER_SA_IDS "$SPICEDB_SA_ID"; do
        [ "$id" = "$SPICEDB_PROBE_SA_ID" ] && continue
        errf="$(mktemp)"; rc=0
        gcloud auth print-identity-token --impersonate-service-account "$(sa_email "$id")" --audiences "$EXIT_URL" >/dev/null 2>"$errf" || rc=$?
        if [ "$rc" -eq 0 ]; then
            echo "[FAIL] the operator can still impersonate $(sa_email "$id") (Token Creator held): remove it; the exit checks use the probe accounts only"; failed=1
        elif gcloud_permission_denied "$errf" "$rc"; then echo "[PASS] the operator cannot impersonate $(sa_email "$id") (permission denied)"
        else
            echo "[FAIL] could not verify that the operator cannot impersonate $(sa_email "$id"): the error is not a classified permission denial (exit ${rc}):"; sed 's/^/       /' "$errf"; failed=1
        fi
        rm -f "$errf"
    done
    spicedb_check_lockdown || failed=1
    [ "$failed" = 0 ] || die "P1 exit checks FAILED (see [FAIL] above)"
    echo "=== P1 exit checks passed ==="
}
if [ "$MODE" = "exit-checks" ]; then exit_checks; exit 0; fi
[ "$MODE" = "apply" ] && echo "=== APPLY: resources will be created in ${PROJECT_ID} ===" || echo "=== DRY RUN: nothing is changed; commands marked [plan] are what --apply runs ==="

DEFERRED_ITEMS=()   # exactly what this run could not do, printed at the end
# run <description> <command...>: print in dry-run, run in apply. A failing command stops the script (set -e).
run() {
    local what="$1"; shift
    if [ "$MODE" = "apply" ]; then echo "[run ] ${what}"; "$@"; else printf "[plan] %s:" "$what"; printf " %q" "$@"; echo; fi
}

# --- 0a. GUARDS before anything is probed or changed: registration, pinned digest, Cloud SQL connection budget ---------------------------
# Registered clients: this service and its migrate job must be rows of scripts/config/cloud-sql-clients.conf (the budget guard counts only rows).
for client in "$SPICEDB_SERVICE" "$SPICEDB_MIGRATE_JOB"; do
    rc=0; cloud_sql_registered "$client" || rc=$?
    if [ "$rc" -eq 0 ]; then echo "[ok  ] ${client} is registered in the Cloud SQL client registry"
    elif [ "$rc" -eq "$CSQ_NOT_REGISTERED" ]; then die "ABORTING: ${client} is not a row of scripts/config/cloud-sql-clients.conf: register it (max instances, connections) before provisioning its database."
    else die "ABORTING: the Cloud SQL client registry could not be read (exit ${rc})."; fi
done
# Digest pin (D-88/D-90): the migrate job and the service run exactly this reference, never a tag.
source "${REPO:?run: source scripts/cloud-env.sh}/scripts/lib/image-digest.sh"
assert_digest_ref "$SPICEDB_IMAGE" >/dev/null || die "ABORTING: SPICEDB_IMAGE ${SPICEDB_IMAGE} is not a digest reference."
echo "[ok  ] image pinned by digest: ${SPICEDB_IMAGE}"
# Budget guard: the end state of P1 is the service plus its migration (the scenario build-deploy-spicedb.sh checks). --apply refuses on a failure; the
# dry run reports it. An override goes through the ONE audited helper (CSQ_OVERRIDE=true CSQ_OVERRIDE_REASON=...), in --apply only.
CSQ_DEPLOYING="$SPICEDB_SERVICE"; CSQ_MIGRATE="$SPICEDB_MIGRATE_JOB"
if [ "$MODE" = "apply" ]; then check_cloud_sql_budget
else
    rc=0; _csq check --deploying "$CSQ_DEPLOYING" --migrate "$CSQ_MIGRATE" || rc=$?
    if [ "$rc" -eq 0 ]; then echo "[ok  ] Cloud SQL budget guard passes: --apply may start"
    else echo "[FAIL] the Cloud SQL budget guard refuses (exit ${rc}, see above): --apply would stop here"; fi
fi
unset CSQ_MIGRATE

# --- 0. PREFLIGHT: every existence probe runs BEFORE the first change, so a permission or network error aborts with nothing half-created ----
HAVE=" "
note() { HAVE="${HAVE}$1 "; }
has() { [[ "$HAVE" == *" $1 "* ]]; }
probe_secret_binding() {   # <secret> <sa email>
    gc_nonempty gcloud secrets get-iam-policy "$1" --flatten "bindings[].members" \
        --filter "bindings.role=${SECRET_ACCESSOR_ROLE} AND bindings.members=serviceAccount:${2}" --format "value(bindings.members)" "${PROJ[@]}"
}
# service accounts and databases: a `describe` NOT_FOUND names no resource (gcloud-notfound.conf has no row), so probe with list: exit 0 + empty = absent
PROVISIONED_SA_IDS="${SPICEDB_SA_ID} ${SPICEDB_PROBE_SA_ID} ${SPICEDB_PROBE_DENIED_SA_ID} ${SPICEDB_SCHEMA_SA_ID}"   # runtime identity + the two exit-check probes + the schema job's identity
for id in $PROVISIONED_SA_IDS; do
    gc_list_nonempty gcloud iam service-accounts list --filter "email=$(sa_email "$id")" --format "value(email)" "${PROJ[@]}" && note "sa:${id}"
done
# the role must exist WITH the instance condition (same text as the grant and the teardown); an unconditional one is a finding, never "already granted"
for role in $SPICEDB_SA_ROLES; do
    gc_try gcloud projects get-iam-policy "$PROJECT_ID" --flatten "bindings[].members" \
        --filter "bindings.role=${role} AND bindings.members=serviceAccount:${SPICEDB_SA}" --format "value(bindings.role,bindings.condition.expression)" || GC_OUT=""
    TAB=$'\t'
    if printf '%s\n' "$GC_OUT" | grep -qxF "${role}${TAB}${SPICEDB_SA_ROLE_CONDITION_EXPRESSION}"; then note "role:${role}"; fi
    # grep -qx "<role><TAB>*": -x = whole line, and "<TAB>*" = zero or more tabs, so it matches ONLY a binding with an EMPTY condition column (an unconditional
    # grant); a conditioned line "<role><TAB><expression>" has more after the tab and does not match. Role names contain no regex metacharacters but "." and "/".
    if printf '%s\n' "$GC_OUT" | grep -qx "${role}${TAB}*"; then die "ABORTING: ${SPICEDB_SA} holds ${role} WITHOUT the instance condition. Remove that binding deliberately (gcloud projects remove-iam-policy-binding ... --condition None), then re-run."; fi
done
gc_exists gcloud secrets describe "$SPICEDB_PSK_SECRET" "${PROJ[@]}" && note psk
gc_exists gcloud secrets describe "$SPICEDB_URI_SECRET" "${PROJ[@]}" && note uri
gc_nonempty gcloud sql users list --instance "$SPICEDB_SQL_INSTANCE" --filter "name=${SPICEDB_DB_USER}" --format "value(name)" "${PROJ[@]}" && note user
gc_list_nonempty gcloud sql databases list --instance "$SPICEDB_SQL_INSTANCE" --filter "name=${SPICEDB_DB}" --format "value(name)" "${PROJ[@]}" && note db
if has uri; then probe_secret_binding "$SPICEDB_URI_SECRET" "$SPICEDB_SA" && note "bind:uri:${SPICEDB_SA}"; fi
if has psk; then
    probe_secret_binding "$SPICEDB_PSK_SECRET" "$SPICEDB_SA" && note "bind:psk:${SPICEDB_SA}"
    for id in $SPICEDB_CALLER_SA_IDS; do probe_secret_binding "$SPICEDB_PSK_SECRET" "$(sa_email "$id")" && note "bind:psk:$(sa_email "$id")"; done
fi
gc_exists gcloud run jobs describe "$SPICEDB_MIGRATE_JOB" --region "$REGION" "${PROJ[@]}" && note job
if gc_exists gcloud run services describe "$SPICEDB_SERVICE" --region "$REGION" "${PROJ[@]}"; then
    note service
    for id in $SPICEDB_CALLER_SA_IDS; do
        gc_nonempty gcloud run services get-iam-policy "$SPICEDB_SERVICE" --region "$REGION" --flatten "bindings[].members" \
            --filter "bindings.role=${SPICEDB_INVOKER_ROLE} AND bindings.members=serviceAccount:$(sa_email "$id")" --format "value(bindings.members)" "${PROJ[@]}" && note "invoke:$(sa_email "$id")"
    done
fi
echo "[probe] preflight done; any error above would have aborted before a change"

# --- 1. service account ------------------------------------------------------------------------------------------------------------
for id in $PROVISIONED_SA_IDS; do
    if has "sa:${id}"; then echo "[skip] service account $(sa_email "$id") exists"; continue; fi
    case "$id" in
        "$SPICEDB_SA_ID") desc="SpiceDB runtime (Cloud SQL client + its two secrets)" ;;
        "$SPICEDB_PROBE_SA_ID") desc="SpiceDB exit-check probe: listed caller (invoker + preshared key), nothing else" ;;
        "$SPICEDB_SCHEMA_SA_ID") desc="SpiceDB schema job (spicedb-schema): invoker on the service + preshared key accessor, nothing else" ;;
        *) desc="SpiceDB exit-check probe that is NOT a caller and holds no role" ;;
    esac
    run "create service account ${id}" gcloud iam service-accounts create "$id" --display-name "$desc" "${PROJ[@]}"
done

for role in $SPICEDB_SA_ROLES; do
    if has "role:${role}"; then echo "[skip] ${SPICEDB_SA} already has ${role}"
    else run "grant ${role} limited to the shared instance" gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:${SPICEDB_SA}" --role "$role" --condition "$SPICEDB_SA_ROLE_CONDITION" --quiet; fi
done

# --- 2. secrets (values generated here, piped, never shown) -------------------------------------------------------------------------
gen_password() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "$SPICEDB_DB_PASSWORD_LENGTH"; }

if has psk; then echo "[skip] secret ${SPICEDB_PSK_SECRET} exists"
elif [ "$MODE" = "apply" ]; then
    echo "[run ] create secret ${SPICEDB_PSK_SECRET} (generated, length checked, piped)"
    PSK="$(openssl rand -base64 "$SPICEDB_PSK_BYTES" | tr -d '\n')"   # a variable first: a failed generator never creates a secret from an empty pipe
    [ "${#PSK}" -eq $(( (SPICEDB_PSK_BYTES + 2) / 3 * 4 )) ] || die "preshared key generation failed (unexpected length ${#PSK})"
    printf '%s' "$PSK" | gcloud secrets create "$SPICEDB_PSK_SECRET" --data-file=- --replication-policy=automatic "${PROJ[@]}"
    unset PSK
else echo "[plan] create secret ${SPICEDB_PSK_SECRET}: openssl rand -base64 ${SPICEDB_PSK_BYTES} | gcloud secrets create ${SPICEDB_PSK_SECRET} --data-file=- --replication-policy=automatic"; fi

# The database user and the URI secret hold the same password. Secret first (so the password is never lost), then the user; a re-run after a
# failure in between reads the password back from the secret, in memory only.
URI_EXISTS=false; USER_EXISTS=false
has uri && URI_EXISTS=true
has user && USER_EXISTS=true

if has db; then echo "[skip] database ${SPICEDB_DB} exists"
else run "create database" gcloud sql databases create "$SPICEDB_DB" --instance "$SPICEDB_SQL_INSTANCE" "${PROJ[@]}"; fi

uri_for() { echo "postgresql://${SPICEDB_DB_USER}:${1}@/${SPICEDB_DB}?host=/cloudsql/${SQL_CONN}"; }
if [ "$URI_EXISTS" = true ] && [ "$USER_EXISTS" = true ]; then
    echo "[skip] secret ${SPICEDB_URI_SECRET} and database user ${SPICEDB_DB_USER} exist"
elif [ "$MODE" = "apply" ]; then
    if [ "$URI_EXISTS" = true ]; then   # secret without user: recover the password from the secret
        echo "[run ] create database user ${SPICEDB_DB_USER} through the Cloud SQL Admin API (password read back from ${SPICEDB_URI_SECRET}, not shown)"
        PW="$(gcloud secrets versions access latest --secret "$SPICEDB_URI_SECRET" "${PROJ[@]}")"; PW="${PW#*"${SPICEDB_DB_USER}":}"; PW="${PW%%@*}"
        [ -n "$PW" ] || die "could not read the password back from ${SPICEDB_URI_SECRET}"
        sql_user_apply insert "$PW"
    elif [ "$USER_EXISTS" = true ]; then
        die "database user ${SPICEDB_DB_USER} exists but secret ${SPICEDB_URI_SECRET} does not: its password is unknown. Reset it deliberately, create the secret by hand, and re-run (the reset is the Cloud SQL Admin API users.update, or: gcloud sql users set-password ${SPICEDB_DB_USER} --instance ${SPICEDB_SQL_INSTANCE} --prompt-for-password)."
    else
        echo "[run ] create secret ${SPICEDB_URI_SECRET} and database user ${SPICEDB_DB_USER} (generated password, not shown)"
        PW="$(gen_password)"; [ "${#PW}" -eq "$SPICEDB_DB_PASSWORD_LENGTH" ] || die "password generation failed"
        uri_for "$PW" | tr -d '\n' | gcloud secrets create "$SPICEDB_URI_SECRET" --data-file=- --replication-policy=automatic "${PROJ[@]}"
        sql_user_apply insert "$PW"
    fi
    unset PW
else
    [ "$URI_EXISTS" = false ] && echo "[plan] create secret ${SPICEDB_URI_SECRET}: <generated postgresql URI over the Cloud SQL socket> | gcloud secrets create ${SPICEDB_URI_SECRET} --data-file=- --replication-policy=automatic"
    [ "$USER_EXISTS" = false ] && echo "[plan] create database user ${SPICEDB_DB_USER} through the Cloud SQL Admin API (curl, token and body on descriptors, password never an argument): POST ${SQL_ADMIN_API}/projects/${PROJECT_ID}/instances/${SPICEDB_SQL_INSTANCE}/users, then poll the operation to DONE"
    [ "$USER_EXISTS" = true ] && [ "$URI_EXISTS" = false ] && echo "[FAIL] user exists but the secret does not: --apply would stop (password unknown); see the message it prints"
fi

# --- 3. secret access (per secret, never project-wide) ------------------------------------------------------------------------------
bind_secret() {   # <key> <secret> <sa email>
    if has "bind:${1}:${3}"; then echo "[skip] ${3} can already read ${2}"
    else run "let ${3} read ${2}" gcloud secrets add-iam-policy-binding "$2" --member "serviceAccount:${3}" --role "$SECRET_ACCESSOR_ROLE" "${PROJ[@]}" --quiet; fi
}
bind_secret uri "$SPICEDB_URI_SECRET" "$SPICEDB_SA"
bind_secret psk "$SPICEDB_PSK_SECRET" "$SPICEDB_SA"
for id in $SPICEDB_CALLER_SA_IDS; do bind_secret psk "$SPICEDB_PSK_SECRET" "$(sa_email "$id")"; done

# --- 4. invoker bindings (need the service) -----------------------------------------------------------------------------------------
if has service; then
    for id in $SPICEDB_CALLER_SA_IDS; do
        sa="$(sa_email "$id")"
        if has "invoke:${sa}"; then echo "[skip] ${sa} can already invoke ${SPICEDB_SERVICE}"
        else run "let ${sa} invoke ${SPICEDB_SERVICE}" gcloud run services add-iam-policy-binding "$SPICEDB_SERVICE" --region "$REGION" \
            --member "serviceAccount:${sa}" --role "$SPICEDB_INVOKER_ROLE" "${PROJ[@]}" --quiet; fi
    done
else
    DEFERRED_ITEMS+=("invoker bindings on ${SPICEDB_SERVICE} for: ${SPICEDB_CALLER_SA_IDS} (the service does not exist: run scripts/build-deploy-spicedb.sh, then re-run this script)")
    echo "[wait] service ${SPICEDB_SERVICE} does not exist yet: invoker bindings deferred. Run scripts/build-deploy-spicedb.sh, then re-run this script."
fi

# --- 4b. the migrate job (`spicedb migrate head`) at the pinned digest -------------------------------------------------------------------
# ONE implementation: scripts/build-deploy-spicedb.sh --migrate-job (copies the pinned image if absent, creates the job with the runtime identity and ONLY
# the URI secret, executes it). It needs the manual database step below (lockdown) first, so it is deferred until that is confirmed. An existing job is
# left alone here: a digest bump or a re-run is that script's job (describe before create).
if has job; then echo "[skip] job ${SPICEDB_MIGRATE_JOB} exists (a digest bump or re-run: bash scripts/build-deploy-spicedb.sh --migrate-job)"
elif [ "${SPICEDB_DB_LOCKDOWN_DONE:-}" != "1" ]; then
    DEFERRED_ITEMS+=("migrate job ${SPICEDB_MIGRATE_JOB} (the manual lockdown step is not confirmed: export SPICEDB_DB_LOCKDOWN_DONE=1, then re-run this script)")
    echo "[wait] job ${SPICEDB_MIGRATE_JOB} deferred: the manual lockdown step below is not confirmed (export SPICEDB_DB_LOCKDOWN_DONE=1, then re-run this script)."
else
    [ "$MODE" = "apply" ] || echo "[plan] lockdown proof first: scripts/spicedb/check_lockdown.js connects as ${SPICEDB_DB_USER} to every other database and must find nothing readable or creatable"
    run "create and execute the migrate job at ${SPICEDB_IMAGE} (the delegate runs the lockdown proof first)" bash "$(dirname "${BASH_SOURCE[0]}")/../build-deploy-spicedb.sh" --migrate-job; fi

# --- 4c. alerts are data: the policy must be in scripts/alerts.json (applied by scripts/setup-alerts.sh, dry run first) ---------------------------------
need_python
ALERTS_JSON="${ALERTS_CONFIG:-$(dirname "${BASH_SOURCE[0]}")/../alerts.json}"   # ALERTS_CONFIG: tests
MISSING="$("$SPICEDB_PY" -c 'import json,sys; names={p["name"] for p in json.load(open(sys.argv[1]))["policies"]}; print("\n".join(n for n in sys.argv[2].split("|") if n not in names))' "$ALERTS_JSON" "$SPICEDB_ALERT_POLICIES")"
[ -z "$MISSING" ] || die "ABORTING: alert policy missing from scripts/alerts.json: ${MISSING}"
echo "[ok  ] alert policies present as data in scripts/alerts.json: ${SPICEDB_ALERT_POLICIES//|/, }. Apply: bash scripts/setup-alerts.sh (dry run), then --apply"

# --- 5. REQUIRED manual step: database isolation (a person runs this SQL once; the scripts cannot, it needs a postgres session) ------------
echo
echo "=== REQUIRED P1 STEP (manual, once, before the first migrate): scripts/spicedb/lockdown.sql ==="
echo "Users created through the Cloud SQL API are cloudsqlsuperuser members, which on this shared instance can reach the app and Permify databases."
echo "Make ${SPICEDB_DB_USER} the owner of database ${SPICEDB_DB} only, without that role. Then: export SPICEDB_DB_LOCKDOWN_DONE=1"
grep -v '^-- ' "$(dirname "${BASH_SOURCE[0]}")/lockdown.sql" | sed 's/^/    /'

# --- teardown (exact commands; P1 creates nothing that anything reads, so this is always safe before P4) ---------------------------------
echo
echo "=== TEARDOWN (reverse order; copy what you need) ==="
echo "gcloud run services delete ${SPICEDB_SERVICE} --region ${REGION} --project ${PROJECT_ID} --quiet"
echo "gcloud run jobs delete ${SPICEDB_MIGRATE_JOB} --region ${REGION} --project ${PROJECT_ID} --quiet"
echo "gcloud secrets delete ${SPICEDB_URI_SECRET} --project ${PROJECT_ID} --quiet"
echo "gcloud secrets delete ${SPICEDB_PSK_SECRET} --project ${PROJECT_ID} --quiet"
echo "gcloud sql databases delete ${SPICEDB_DB} --instance ${SPICEDB_SQL_INSTANCE} --project ${PROJECT_ID} --quiet"
echo "gcloud sql users delete ${SPICEDB_DB_USER} --instance ${SPICEDB_SQL_INSTANCE} --project ${PROJECT_ID} --quiet"
for role in $SPICEDB_SA_ROLES; do
    printf 'gcloud projects remove-iam-policy-binding %s --member serviceAccount:%s --role %s --condition %q --quiet\n' "$PROJECT_ID" "$SPICEDB_SA" "$role" "$SPICEDB_SA_ROLE_CONDITION"
done
for id in $PROVISIONED_SA_IDS; do echo "gcloud iam service-accounts delete $(sa_email "$id") --project ${PROJECT_ID} --quiet"; done
echo "gcloud artifacts docker images delete ${SPICEDB_IMAGE} --delete-tags --project ${PROJECT_ID} --quiet"
echo
if [ "${#DEFERRED_ITEMS[@]}" -gt 0 ]; then
    echo "DEFERRED (not done by this run; each needs the step named):"
    for item in "${DEFERRED_ITEMS[@]}"; do echo "  - ${item}"; done
else echo "Nothing deferred."; fi
echo "Not done by this script by design: the manual lockdown SQL (a person), the restore drill, applying alerts (scripts/setup-alerts.sh), and Token Creator on the two probe accounts (the operator's own decision)."
echo "=== ${MODE} complete ==="
