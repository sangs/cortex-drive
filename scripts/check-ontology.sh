#!/bin/bash
# Pre-deploy ontology gate (D-22/D-23 P1, 2026-12-02). Sourced by every build-deploy-*.sh that ships code reading the
# ontology (gateway, MCP, Bento, worker). Aborts the deploy when:
#   - a generated file (src/mcp_server/ontology_generated.py, cortex-gateway/config/domain_manifests.json) is stale
#     against ontology/registry.yaml + ontology/domains/*.yaml;
#   - any ontology value differs from tests/ontology/golden_ontology_snapshot.json (an unreviewed ontology change);
#   - the registry fails validation.
# Intended changes: run scripts/generate_ontology.py, then tests/ontology/test_ontology_golden.py --update, and review
# the golden diff. Override (not recommended): SKIP_ONTOLOGY_CHECK=true.
echo "--- Ontology gate (generated files up to date, golden snapshot unchanged)..."
if ! ( cd "${REPO}" && .venv/bin/python scripts/generate_ontology.py --check \
        && .venv/bin/python -m unittest -q tests.ontology.test_ontology_golden tests.ontology.test_ontology_registry ); then
    echo "❌ ABORTING: the ontology gate failed (see above)."
    if [ "${SKIP_ONTOLOGY_CHECK:-false}" != "true" ]; then
        exit 1
    fi
    echo "⚠️  SKIP_ONTOLOGY_CHECK=true: deploying anyway."
fi
