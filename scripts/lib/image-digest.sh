#!/bin/bash
# Shared by every deploy script (D-88, owner 2026-12-16): deploy the IMAGE DIGEST that a build produced, never the mutable
# `:latest` tag. Two builds of one service at once used to deploy each other's image, and the revision did not record what
# was built. `:latest` may still be pushed as a human-friendly tag; it is never what gets deployed.
#
# Source it:  source "${REPO}/scripts/lib/image-digest.sh"
#   IMAGE_REF="$(build_image_digest "${REGISTRY}/cortex-mcp" ${BUILD_FLAGS} --tag "${REGISTRY}/cortex-mcp:latest" .)"
#   gcloud run deploy ... --image "${IMAGE_REF}"
#
# The digest comes from the build's OWN result (`gcloud builds submit --format=value(results.images[...])`), not from a
# later lookup of :latest, which another build could already have moved. Every failure returns non-zero with a message;
# there is no fallback to a tag.
IMAGE_DIGEST_RE='^sha256:[0-9a-f]{64}$'

# assert_digest_ref <ref>: ref must be <repo>@sha256:<64 hex>; echoes it, else fails.
assert_digest_ref() {
    local ref="${1:-}"
    if [[ "${ref}" =~ ^[^@:[:space:]][^@[:space:]]*@sha256:[0-9a-f]{64}$ ]]; then echo "${ref}"; return 0; fi
    echo "ERROR: '${ref}' is not an image digest reference (<repo>@sha256:<64 hex>); refusing to deploy a tag." >&2
    return 1
}

# build_image_digest <image-repo-without-tag> <gcloud builds submit args...>
# Runs the build (build output streams to stderr) and echoes <image-repo>@sha256:<digest> of the image THIS build pushed.
build_image_digest() {
    local repo="${1:?image repo without tag}"; shift
    local out line name digest
    if ! out="$(gcloud builds submit "$@" --format='value(results.images[0].name,results.images[0].digest)')"; then
        echo "ERROR: gcloud builds submit failed for ${repo}; nothing to deploy." >&2; return 1
    fi
    line="$(printf '%s\n' "${out}" | awk 'NF' | tail -n 1)"
    name="$(printf '%s' "${line}" | cut -f1)"
    digest="$(printf '%s' "${line}" | cut -f2)"
    if ! [[ "${digest}" =~ ${IMAGE_DIGEST_RE} ]]; then
        echo "ERROR: build of ${repo} reported no image digest (got '${line}'); refusing to fall back to :latest." >&2; return 1
    fi
    if [ -n "${name}" ] && [ "${name%%[:@]*}" != "${repo}" ] && [ "${name%:*}" != "${repo}" ]; then
        echo "ERROR: build result image '${name}' is not ${repo}; refusing to deploy it." >&2; return 1
    fi
    assert_digest_ref "${repo}@${digest}"
}

# service_image_digest <cloud-run-service>: digest reference of the image the revision SERVING traffic runs (for jobs that
# reuse a service's image). Never the latest ready revision: after a candidate deploy (no traffic) that is the untested
# candidate. Exactly one revision must hold 100% of traffic; a split or no traffic fails (pin explicitly instead, e.g.
# GATEWAY_IMAGE=<repo>@sha256:...). Echoes <repo>@sha256:<digest>.
service_image_digest() {
    local svc="${1:?service}" traffic rev ref
    traffic="$(gcloud run services describe "${svc}" --region "${REGION:?}" --project "${PROJECT_ID:?}" \
        --format='json(status.traffic)')" || { echo "ERROR: cannot describe service ${svc}." >&2; return 1; }
    rev="$(printf '%s' "${traffic}" | node -e '
let d = ""; process.stdin.on("data", c => d += c).on("end", () => {
    let t; try { t = (JSON.parse(d).status || {}).traffic || []; } catch (e) { t = []; }
    const live = t.filter(x => (x.percent || 0) > 0);
    if (live.length === 1 && live[0].percent === 100 && live[0].revisionName) process.stdout.write(live[0].revisionName);
});')"
    if [ -z "${rev}" ]; then
        echo "ERROR: ${svc} has no single revision with 100% of traffic (split or none); pin the image explicitly (<repo>@sha256:...)." >&2
        return 1
    fi
    ref="$(gcloud run revisions describe "${rev}" --region "${REGION}" --project "${PROJECT_ID}" \
        --format='value(status.imageDigest)')" || { echo "ERROR: cannot describe revision ${rev}." >&2; return 1; }
    assert_digest_ref "${ref}"
}
