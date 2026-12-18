#!/bin/bash
# Shared by every deploy script (D-88, owner 2026-12-16): deploy the IMAGE DIGEST that a build produced, never the mutable
# `:latest` tag. Two builds of one service at once used to deploy each other's image, and the revision did not record what
# was built. `:latest` may still be pushed as a human-friendly tag; it is never what gets deployed.
#
# Source it:  source "${REPO}/scripts/lib/image-digest.sh"
#   IMAGE_REF="$(build_image_digest "${REGISTRY}/cortex-mcp" ${BUILD_FLAGS} --tag "${REGISTRY}/cortex-mcp:latest" .)"
#   gcloud run deploy ... --image "${IMAGE_REF}"
#
# The digest comes from the build's OWN result, not from a later lookup of :latest, which another build could already
# have moved. `gcloud builds submit` prints the build log to STDOUT, so capturing it would swallow the log and hide a
# failed build's error. So the build is submitted with --async (stdout = the build id only), the log is streamed to
# stderr with `gcloud builds log --stream`, and the result (status, image name, digest, log URL) is read with
# `gcloud builds describe <id>`. Unless the status is SUCCESS and a digest exists, it fails loudly and prints the log URL.
# There is no fallback to a tag.
# shellcheck source=cloud-run-traffic.sh
. "$(dirname "${BASH_SOURCE[0]}")/cloud-run-traffic.sh"   # serving_revision: one rule for "what serves traffic"
# Build wait (the log stream can end before the build does): poll `builds describe` until a terminal status.
# Named constants; override per run through the environment.
BUILD_TERMINAL_STATUSES=" SUCCESS FAILURE INTERNAL_ERROR TIMEOUT CANCELLED EXPIRED "
BUILD_POLL_SECONDS="${BUILD_POLL_SECONDS:-10}"
# Overall wait: BUILD_WAIT_TIMEOUT_SECONDS, else BUILD_TIMEOUT_SECONDS + BUILD_QUEUE_TTL_SECONDS + BUILD_WAIT_MARGIN_SECONDS
# (scripts/build-flags.sh). A describe call may fail transiently: BUILD_DESCRIBE_MAX_FAILURES in a row fail the wait.
BUILD_DESCRIBE_MAX_FAILURES="${BUILD_DESCRIBE_MAX_FAILURES:-5}"
IMAGE_DIGEST_RE='^sha256:[0-9a-f]{64}$'

# assert_digest_ref <ref>: ref must be <repo>@sha256:<64 hex>; echoes it, else fails.
assert_digest_ref() {
    local ref="${1:-}"
    if [[ "${ref}" =~ ^[^@:[:space:]][^@[:space:]]*@sha256:[0-9a-f]{64}$ ]]; then echo "${ref}"; return 0; fi
    echo "ERROR: '${ref}' is not an image digest reference (<repo>@sha256:<64 hex>); refusing to deploy a tag." >&2
    return 1
}

# build_image_digest <image-repo-without-tag> <gcloud builds submit args...>   (needs PROJECT_ID)
# Runs the build (log streams to stderr) and echoes <image-repo>@sha256:<digest> of the image THIS build pushed.
build_image_digest() {
    local repo="${1:?image repo without tag}"; shift
    local id res status name digest url
    id="$(gcloud builds submit "$@" --async --format='value(id)' | awk 'NF' | tail -n 1)" || id=""
    if [ -z "${id}" ]; then echo "ERROR: gcloud builds submit did not start a build for ${repo}; nothing to deploy." >&2; return 1; fi
    echo "Build ${id} started for ${repo}" >&2
    gcloud builds log --stream "${id}" --project "${PROJECT_ID:?run: source scripts/cloud-env.sh}" >&2 \
        || echo "WARNING: could not stream the log of build ${id}; the result is read from the build record." >&2
    local wait="${BUILD_WAIT_TIMEOUT_SECONDS:-$((${BUILD_TIMEOUT_SECONDS:?source scripts/build-flags.sh} + ${BUILD_QUEUE_TTL_SECONDS:?} + ${BUILD_WAIT_MARGIN_SECONDS:?}))}"
    local deadline=$((SECONDS + wait)) fails=0
    while :; do
        if ! res="$(gcloud builds describe "${id}" --project "${PROJECT_ID}" \
            --format='value(status,results.images[0].name,results.images[0].digest,logUrl)')"; then
            fails=$((fails + 1))
            if [ "${fails}" -ge "${BUILD_DESCRIBE_MAX_FAILURES}" ] || [ "${SECONDS}" -ge "${deadline}" ]; then
                echo "ERROR: cannot read the result of build ${id} (${fails} failed attempts)." >&2; return 1
            fi
            sleep "${BUILD_POLL_SECONDS}"; continue
        fi
        fails=0
        res="$(printf '%s\n' "${res}" | awk 'NF' | tail -n 1)"
        status="$(printf '%s' "${res}" | cut -f1)"; url="$(printf '%s' "${res}" | cut -f4)"
        case "${BUILD_TERMINAL_STATUSES}" in *" ${status} "*) break;; esac
        if [ "${SECONDS}" -ge "${deadline}" ]; then
            echo "ERROR: build ${id} of ${repo} still '${status:-unknown}' after ${wait}s; log: ${url:-unknown}" >&2; return 1
        fi
        sleep "${BUILD_POLL_SECONDS}"
    done
    name="$(printf '%s' "${res}" | cut -f2)"; digest="$(printf '%s' "${res}" | cut -f3)"
    if [ "${status}" != "SUCCESS" ]; then
        echo "ERROR: build ${id} of ${repo} ended with status '${status:-unknown}'; log: ${url:-unknown}" >&2; return 1
    fi
    if ! [[ "${digest}" =~ ${IMAGE_DIGEST_RE} ]]; then
        echo "ERROR: build ${id} of ${repo} reported no image digest (got '${res}'); refusing to fall back to :latest. Log: ${url:-unknown}" >&2; return 1
    fi
    if [ -n "${name}" ] && [ "${name%%[:@]*}" != "${repo}" ] && [ "${name%:*}" != "${repo}" ]; then
        echo "ERROR: build result image '${name}' is not ${repo}; refusing to deploy it." >&2; return 1
    fi
    assert_digest_ref "${repo}@${digest}"
}

# service_image_digest <cloud-run-service>: digest reference of the image the revision SERVING traffic runs (for jobs that
# reuse a service's image). Never the latest ready revision: after a candidate deploy (no traffic) that is the untested
# candidate. Uses serving_revision (scripts/lib/cloud-run-traffic.sh): exactly one revision may serve traffic; a split or
# none fails (pin the image explicitly, e.g. GATEWAY_IMAGE=<repo>@sha256:...). Echoes <repo>@sha256:<digest>.
service_image_digest() {
    local svc="${1:?service}" rev ref
    rev="$(serving_revision "${svc}")" || { echo "ERROR: cannot resolve the serving revision of ${svc}; pin the image explicitly (<repo>@sha256:...)." >&2; return 1; }
    ref="$(gcloud run revisions describe "${rev}" --region "${REGION:?}" --project "${PROJECT_ID:?}" \
        --format='value(status.imageDigest)')" || { echo "ERROR: cannot describe revision ${rev}." >&2; return 1; }
    assert_digest_ref "${ref}"
}

# job_image_digest <cloud-run-job>: the digest reference the job runs now (jobs are deployed by digest since D-88).
job_image_digest() {
    local job="${1:?job}" img
    command -v jq >/dev/null || { echo "ERROR: jq is required" >&2; return 1; }
    img="$(gcloud run jobs describe "${job}" --region "${REGION:?}" --project "${PROJECT_ID:?}" --format=json \
        | jq -r '.spec.template.spec.template.spec.containers[0].image // empty')" || { echo "ERROR: cannot describe job ${job}." >&2; return 1; }
    assert_digest_ref "${img}"
}
