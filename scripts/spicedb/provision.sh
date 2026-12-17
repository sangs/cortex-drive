#!/bin/bash
# P1 provisioning of the SpiceDB cloud resources (design section 3; owner decision D-87: bash + gcloud, dry-run by default).
# Usage: source scripts/cloud-env.sh && bash scripts/spicedb/provision.sh [--dry-run | --apply]
#   --dry-run  (default) checks what exists (read-only calls) and PRINTS every command it would run; changes nothing.
#   --apply    runs the missing steps, in order. Idempotent: an existing resource is skipped, so a re-run after a failure continues.
# All names, roles and sizes come from scripts/config/spicedb.conf; the Cloud SQL instance from scripts/config/cloud-sql-clients.conf.
#
# SECURITY: run --apply ONLY from a single-user operator machine, never from shared CI or a shared host. The generated secrets live in this
# shell's memory for the duration of the run (piped to Secret Manager, never printed, never an argument, never on disk), and the run uses the
# operator's own gcloud credentials. The database password reaches Cloud SQL through the Admin API (scripts/spicedb/sql_user.sh), not through gcloud.
#
# RUN ORDER (a datastore not at head leaves SpiceDB NOT_SERVING, so migrate BEFORE the first deploy):
#   1. this script --apply                      service account, secrets, database, user, secret access
#   2. psql the SQL in scripts/spicedb/lockdown.sql (printed below; a person, once), then export SPICEDB_DB_LOCKDOWN_DONE=1
#   3. scripts/build-deploy-spicedb.sh          copies the image, runs `migrate head`, then deploys
#   4. this script --apply AGAIN                invoker bindings (they need the service)
# The exact teardown commands are printed at the end.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sql_user.sh"

MODE="dry-run"
case "${1:-}" in
    ""|--dry-run) MODE="dry-run" ;;
    --apply) MODE="apply" ;;
    *) die "usage: provision.sh [--dry-run | --apply]" ;;
esac
[ "$MODE" = "apply" ] && echo "=== APPLY: resources will be created in ${PROJECT_ID} ===" || echo "=== DRY RUN: nothing is changed; commands marked [plan] are what --apply runs ==="

DEFERRED=0
# run <description> <command...>: print in dry-run, run in apply. A failing command stops the script (set -e).
run() {
    local what="$1"; shift
    if [ "$MODE" = "apply" ]; then echo "[run ] ${what}"; "$@"; else printf "[plan] %s:" "$what"; printf " %q" "$@"; echo; fi
}
PROJ=(--project "$PROJECT_ID")

# --- 0. PREFLIGHT: every existence probe runs BEFORE the first change, so a permission or network error aborts with nothing half-created ----
HAVE=" "
note() { HAVE="${HAVE}$1 "; }
has() { [[ "$HAVE" == *" $1 "* ]]; }
probe_secret_binding() {   # <secret> <sa email>
    gc_nonempty gcloud secrets get-iam-policy "$1" --flatten "bindings[].members" \
        --filter "bindings.role=${SECRET_ACCESSOR_ROLE} AND bindings.members=serviceAccount:${2}" --format "value(bindings.members)" "${PROJ[@]}"
}
# service accounts and databases: a `describe` NOT_FOUND names no resource (gcloud-notfound.conf has no row), so probe with list: exit 0 + empty = absent
gc_list_nonempty gcloud iam service-accounts list --filter "email=${SPICEDB_SA}" --format "value(email)" "${PROJ[@]}" && note sa
for role in $SPICEDB_SA_ROLES; do
    gc_nonempty gcloud projects get-iam-policy "$PROJECT_ID" --flatten "bindings[].members" \
        --filter "bindings.role=${role} AND bindings.members=serviceAccount:${SPICEDB_SA}" --format "value(bindings.role)" && note "role:${role}"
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
if gc_exists gcloud run services describe "$SPICEDB_SERVICE" --region "$REGION" "${PROJ[@]}"; then
    note service
    for id in $SPICEDB_CALLER_SA_IDS; do
        gc_nonempty gcloud run services get-iam-policy "$SPICEDB_SERVICE" --region "$REGION" --flatten "bindings[].members" \
            --filter "bindings.role=${SPICEDB_INVOKER_ROLE} AND bindings.members=serviceAccount:$(sa_email "$id")" --format "value(bindings.members)" "${PROJ[@]}" && note "invoke:$(sa_email "$id")"
    done
fi
echo "[probe] preflight done; any error above would have aborted before a change"

# --- 1. service account ------------------------------------------------------------------------------------------------------------
if has sa; then echo "[skip] service account ${SPICEDB_SA} exists"
else run "create service account" gcloud iam service-accounts create "$SPICEDB_SA_ID" --display-name "SpiceDB runtime (Cloud SQL client + its two secrets)" "${PROJ[@]}"; fi

for role in $SPICEDB_SA_ROLES; do
    if has "role:${role}"; then echo "[skip] ${SPICEDB_SA} already has ${role}"
    else run "grant ${role}" gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:${SPICEDB_SA}" --role "$role" --condition None --quiet; fi
done

# --- 2. secrets (values generated here, piped, never shown) -------------------------------------------------------------------------
gen_password() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "$SPICEDB_DB_PASSWORD_LENGTH"; }

if has psk; then echo "[skip] secret ${SPICEDB_PSK_SECRET} exists"
elif [ "$MODE" = "apply" ]; then
    echo "[run ] create secret ${SPICEDB_PSK_SECRET} (generated, piped)"
    openssl rand -base64 "$SPICEDB_PSK_BYTES" | tr -d '\n' | gcloud secrets create "$SPICEDB_PSK_SECRET" --data-file=- --replication-policy=automatic "${PROJ[@]}"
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
    DEFERRED=1
    echo "[wait] service ${SPICEDB_SERVICE} does not exist yet: invoker bindings deferred. Run scripts/build-deploy-spicedb.sh, then re-run this script."
fi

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
    echo "gcloud projects remove-iam-policy-binding ${PROJECT_ID} --member serviceAccount:${SPICEDB_SA} --role ${role} --condition None --quiet"
done
echo "gcloud iam service-accounts delete ${SPICEDB_SA} --project ${PROJECT_ID} --quiet"
echo "gcloud artifacts docker images delete ${SPICEDB_IMAGE} --delete-tags --project ${PROJECT_ID} --quiet"
echo
[ "$DEFERRED" = 1 ] && echo "NOTE: invoker bindings are still to do (service missing)."
echo "=== ${MODE} complete ==="
