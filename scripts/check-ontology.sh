#!/bin/bash
# Pre-deploy ontology gate (D-22/D-23 P1, 2026-12-02). Sourced by every build-deploy-*.sh that ships code reading the
# ontology (gateway, MCP, Bento, worker). Aborts the deploy when:
#   - a generated file (src/mcp_server/ontology_generated.py, cortex-gateway/config/domain_manifests.json) is stale
#     against ontology/registry.yaml + ontology/domains/*.yaml;
#   - any ontology value differs from tests/ontology/golden_ontology_snapshot.json (an unreviewed ontology change);
#   - the registry fails validation.
# Intended changes: run scripts/generate_ontology.py, then tests/ontology/test_ontology_golden.py --update, and review
# the golden diff. Override (audited, not recommended): SKIP_ONTOLOGY_CHECK=true SKIP_ONTOLOGY_CHECK_REASON="<15+ chars>".
source "${REPO}/scripts/lib/audited_override.sh"
echo "--- Ontology gate (generated files up to date, golden snapshot unchanged)..."
# BAML client freshness (D-27): regenerate into a temporary copy and compare with the committed baml_client/.
baml_client_fresh() {
    [ -x "${REPO}/.venv/bin/baml-cli" ] || { echo "baml-cli not installed: pip install baml-py==0.220.0"; return 1; }
    local tmp; tmp=$(mktemp -d)
    cp -R "${REPO}/src/mcp_server/baml_src" "$tmp/baml_src"
    ( cd "$tmp" && "${REPO}/.venv/bin/baml-cli" generate --from baml_src >/dev/null 2>&1 ) || { rm -rf "$tmp"; echo "baml-cli generate failed"; return 1; }
    if diff -r -x __pycache__ "$tmp/baml_client" "${REPO}/src/mcp_server/baml_client" >/dev/null; then rm -rf "$tmp"; return 0; fi
    rm -rf "$tmp"; echo "baml_client is stale: run (cd src/mcp_server && baml-cli generate --from baml_src)"; return 1
}
if ! ( cd "${REPO}" && .venv/bin/python scripts/generate_ontology.py --check && baml_client_fresh \
        && .venv/bin/python -m unittest -q tests.ontology.test_ontology_golden tests.ontology.test_ontology_registry ); then
    echo "❌ ABORTING: the ontology gate failed (see above)."
    audited_override SKIP_ONTOLOGY_CHECK check-ontology.sh "ontology gate" || exit 1
fi
