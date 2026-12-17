#!/bin/bash
# P1 provisioning of the SpiceDB cloud resources (design section 3; owner decision D-87: bash + gcloud, dry-run by default).
# Usage: source scripts/cloud-env.sh && bash scripts/spicedb/provision.sh [--dry-run | --apply]
#   --dry-run  (default) checks what exists (read-only gcloud calls) and PRINTS every command it would run; changes nothing.
#   --apply    runs the missing steps, in order. Idempotent: an existing resource is skipped, so a re-run after a failure continues.
# All names, roles and sizes come from scripts/config/spicedb.conf. Generated secret values (preshared key, database password) are piped
# straight into Secret Manager (or, for the database password, passed to `gcloud sql users create`): never printed, never written to disk.
# Run order: this script, then scripts/build-deploy-spicedb.sh, then this script AGAIN (the invoker bindings need the service to exist).
# The exact teardown commands are printed at the end.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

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
have() { "$@" >/dev/null 2>&1; }                         # read-only existence probe
nonempty() { [ -n "$("$@" 2>/dev/null || true)" ]; }       # read-only probe whose output must be non-empty

PROJ=(--project "$PROJECT_ID")

# --- 1. service account ------------------------------------------------------------------------------------------------------------
if have gcloud iam service-accounts describe "$SPICEDB_SA" "${PROJ[@]}"; then echo "[skip] service account ${SPICEDB_SA} exists"
else run "create service account" gcloud iam service-accounts create "$SPICEDB_SA_ID" --display-name "SpiceDB runtime (Cloud SQL client + its two secrets)" "${PROJ[@]}"; fi

for role in $SPICEDB_SA_ROLES; do
    if nonempty gcloud projects get-iam-policy "$PROJECT_ID" --flatten "bindings[].members" \
        --filter "bindings.role=${role} AND bindings.members=serviceAccount:${SPICEDB_SA}" --format "value(bindings.role)"; then
        echo "[skip] ${SPICEDB_SA} already has ${role}"
    else run "grant ${role}" gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:${SPICEDB_SA}" --role "$role" --condition None --quiet; fi
done

# --- 2. secrets (values generated here, piped, never shown) -------------------------------------------------------------------------
gen_password() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "$SPICEDB_DB_PASSWORD_LENGTH"; }

if have gcloud secrets describe "$SPICEDB_PSK_SECRET" "${PROJ[@]}"; then echo "[skip] secret ${SPICEDB_PSK_SECRET} exists"
elif [ "$MODE" = "apply" ]; then
    echo "[run ] create secret ${SPICEDB_PSK_SECRET} (generated, piped)"
    openssl rand -base64 36 | tr -d '\n' | gcloud secrets create "$SPICEDB_PSK_SECRET" --data-file=- --replication-policy=automatic "${PROJ[@]}"
else echo "[plan] create secret ${SPICEDB_PSK_SECRET}: openssl rand -base64 36 | gcloud secrets create ${SPICEDB_PSK_SECRET} --data-file=- --replication-policy=automatic"; fi

# The database user and the URI secret hold the same password. Secret first (so the password is never lost), then the user; a re-run after a
# failure in between reads the password back from the secret, in memory only.
URI_EXISTS=false; USER_EXISTS=false
have gcloud secrets describe "$SPICEDB_URI_SECRET" "${PROJ[@]}" && URI_EXISTS=true
nonempty gcloud sql users list --instance "$SPICEDB_SQL_INSTANCE" --filter "name=${SPICEDB_DB_USER}" --format "value(name)" "${PROJ[@]}" && USER_EXISTS=true

if have gcloud sql databases describe "$SPICEDB_DB" --instance "$SPICEDB_SQL_INSTANCE" "${PROJ[@]}"; then echo "[skip] database ${SPICEDB_DB} exists"
else run "create database" gcloud sql databases create "$SPICEDB_DB" --instance "$SPICEDB_SQL_INSTANCE" "${PROJ[@]}"; fi

uri_for() { echo "postgresql://${SPICEDB_DB_USER}:${1}@/${SPICEDB_DB}?host=/cloudsql/${SQL_CONN}"; }
if [ "$URI_EXISTS" = true ] && [ "$USER_EXISTS" = true ]; then
    echo "[skip] secret ${SPICEDB_URI_SECRET} and database user ${SPICEDB_DB_USER} exist"
elif [ "$MODE" = "apply" ]; then
    if [ "$URI_EXISTS" = true ]; then   # secret without user: recover the password from the secret
        echo "[run ] create database user ${SPICEDB_DB_USER} (password read back from ${SPICEDB_URI_SECRET}, not shown)"
        PW="$(gcloud secrets versions access latest --secret "$SPICEDB_URI_SECRET" "${PROJ[@]}")"; PW="${PW#*"${SPICEDB_DB_USER}":}"; PW="${PW%%@*}"
        [ -n "$PW" ] || die "could not read the password back from ${SPICEDB_URI_SECRET}"
        gcloud sql users create "$SPICEDB_DB_USER" --instance "$SPICEDB_SQL_INSTANCE" --password "$PW" "${PROJ[@]}"
    elif [ "$USER_EXISTS" = true ]; then
        die "database user ${SPICEDB_DB_USER} exists but secret ${SPICEDB_URI_SECRET} does not: its password is unknown. Reset it deliberately (gcloud sql users set-password ${SPICEDB_DB_USER} --instance ${SPICEDB_SQL_INSTANCE} --prompt-for-password), create the secret by hand, and re-run."
    else
        echo "[run ] create secret ${SPICEDB_URI_SECRET} and database user ${SPICEDB_DB_USER} (generated password, not shown)"
        PW="$(gen_password)"; [ "${#PW}" -eq "$SPICEDB_DB_PASSWORD_LENGTH" ] || die "password generation failed"
        uri_for "$PW" | tr -d '\n' | gcloud secrets create "$SPICEDB_URI_SECRET" --data-file=- --replication-policy=automatic "${PROJ[@]}"
        gcloud sql users create "$SPICEDB_DB_USER" --instance "$SPICEDB_SQL_INSTANCE" --password "$PW" "${PROJ[@]}"
    fi
    unset PW
else
    [ "$URI_EXISTS" = false ] && echo "[plan] create secret ${SPICEDB_URI_SECRET}: <generated postgresql URI over the Cloud SQL socket> | gcloud secrets create ${SPICEDB_URI_SECRET} --data-file=- --replication-policy=automatic"
    [ "$USER_EXISTS" = false ] && echo "[plan] create database user: gcloud sql users create ${SPICEDB_DB_USER} --instance ${SPICEDB_SQL_INSTANCE} --password <generated, same as in the secret>"
    [ "$USER_EXISTS" = true ] && [ "$URI_EXISTS" = false ] && echo "[FAIL] user exists but the secret does not: --apply would stop (password unknown); see the message it prints"
fi

# --- 3. secret access (per secret, never project-wide) ------------------------------------------------------------------------------
bind_secret() {   # <secret> <sa email>
    if nonempty gcloud secrets get-iam-policy "$1" --flatten "bindings[].members" \
        --filter "bindings.role=${SECRET_ACCESSOR_ROLE} AND bindings.members=serviceAccount:${2}" --format "value(bindings.members)" "${PROJ[@]}"; then
        echo "[skip] ${2} can already read ${1}"
    else run "let ${2} read ${1}" gcloud secrets add-iam-policy-binding "$1" --member "serviceAccount:${2}" --role "$SECRET_ACCESSOR_ROLE" "${PROJ[@]}" --quiet; fi
}
bind_secret "$SPICEDB_URI_SECRET" "$SPICEDB_SA"
bind_secret "$SPICEDB_PSK_SECRET" "$SPICEDB_SA"
for id in $SPICEDB_CALLER_SA_IDS; do bind_secret "$SPICEDB_PSK_SECRET" "$(sa_email "$id")"; done

# --- 4. invoker bindings (need the service) -----------------------------------------------------------------------------------------
if have gcloud run services describe "$SPICEDB_SERVICE" --region "$REGION" "${PROJ[@]}"; then
    for id in $SPICEDB_CALLER_SA_IDS; do
        sa="$(sa_email "$id")"
        if nonempty gcloud run services get-iam-policy "$SPICEDB_SERVICE" --region "$REGION" --flatten "bindings[].members" \
            --filter "bindings.role=${SPICEDB_INVOKER_ROLE} AND bindings.members=serviceAccount:${sa}" --format "value(bindings.members)" "${PROJ[@]}"; then
            echo "[skip] ${sa} can already invoke ${SPICEDB_SERVICE}"
        else run "let ${sa} invoke ${SPICEDB_SERVICE}" gcloud run services add-iam-policy-binding "$SPICEDB_SERVICE" --region "$REGION" \
            --member "serviceAccount:${sa}" --role "$SPICEDB_INVOKER_ROLE" "${PROJ[@]}" --quiet; fi
    done
else
    DEFERRED=1
    echo "[wait] service ${SPICEDB_SERVICE} does not exist yet: invoker bindings deferred. Run scripts/build-deploy-spicedb.sh, then re-run this script."
fi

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
