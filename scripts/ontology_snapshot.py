"""
Ontology golden snapshot (Ontology Registry P1, decisions D-22/D-23, 2026-12-01).

Prints, as canonical JSON, every ontology value the product reads today, so the registry refactor can prove it
changes nothing (no-regression proof, plan Part 3 step 3):
  - every list / tuple / set / dict constant in schema_guard.py and domain_registry.py;
  - the derived functions, per domain id and alias (authorized / anchor / backbone / exclusive / other-exclusive
    labels, bridge kinds, aliases, external signal, display name, enabled), per label (manifest, realm, display type,
    bridge candidate class per domain), and the global strings / lists;
  - the gateway JSON mirror (cortex-gateway/config/domain_manifests.json);
  - the BAML enum blocks (src/mcp_server/baml_src/extract.baml);
  - the gateway's composition list (cortex-gateway/index.js COMPOSITION_RELS);
  - entity_catalog.py BRIDGE_REL_TYPES_* (read with ast, no import side effects).

Run under a fixed flag value (domain manifests read ENABLE_DOCUMENT_DOMAIN at import):
    ENABLE_DOCUMENT_DOMAIN=true  .venv/bin/python scripts/ontology_snapshot.py
tests/ontology/test_ontology_golden.py runs it for both values and compares with the committed golden file.
"""
import ast
import inspect
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

import schema_guard as sg  # noqa: E402
import domain_registry as dr  # noqa: E402


def canon(v):
    """JSON-safe and order-stable: sets sorted, lists/tuples keep their order (order can matter to callers)."""
    if isinstance(v, (set, frozenset)):
        return sorted(canon(x) for x in v)
    if isinstance(v, (list, tuple)):
        return [canon(x) for x in v]
    if isinstance(v, dict):
        return {str(k): canon(v[k]) for k in sorted(v, key=str)}
    if isinstance(v, (str, int, float, bool)) or v is None:
        return v
    return repr(v)


def module_constants(mod):
    out = {}
    for name, value in vars(mod).items():
        if name.isupper() and not name.startswith("_") and isinstance(value, (list, tuple, set, frozenset, dict)):
            out[name] = canon(value)
    return out


def unordered(v):
    """For values built from a Python set today (order varies per process, PYTHONHASHSEED): compare as a set.
    Found 2026-12-01: get_anchor_labels('all'), get_backbone_labels('all') / (). Order is irrelevant to their callers
    (Cypher label unions)."""
    return sorted(v) if isinstance(v, list) else v


def call(fn, *args):
    try:
        return canon(fn(*args))
    except Exception as e:  # a call that raises today must still raise the same way
        return f"<raises {type(e).__name__}>"


def derived():
    domains = list(dr.DOMAIN_MANIFESTS)
    names = sorted(set(domains + [a for d in domains for a in (dr.domain_aliases(d) or [])] + ["all", "career"]))
    per_domain = {}
    for d in names:
        per_domain[d] = {
            "canonical_domain": call(dr.canonical_domain, d),
            "authorized": call(dr.get_authorized_labels, d),
            "anchor": unordered(call(dr.get_anchor_labels, d)) if d == "all" else call(dr.get_anchor_labels, d),
            "backbone": unordered(call(dr.get_backbone_labels, d)) if d == "all" else call(dr.get_backbone_labels, d),
            "exclusive": call(dr.get_exclusive_labels, d),
            "other_exclusive": call(dr.get_other_exclusive_labels, d),
            "bridge_source_kinds": call(dr.get_bridge_source_kinds, d),
            "visual_deny": call(dr.get_visual_deny_list, d),
            "external_signal": call(dr.external_signal, d),
            "aliases": call(dr.domain_aliases, d),
            "display_name": call(dr.get_domain_display_name, d),
            "enabled": call(dr.is_domain_enabled, d),
        }
    labels = sorted({l for d in domains for l in (dr.get_authorized_labels(d) or [])} | set(dr.DISCOVERY_LABELS))
    per_label = {}
    for l in labels:
        per_label[l] = {
            "manifest_domain": call(lambda x: (dr.get_manifest_for_label(x) or {}).get("persona"), l),
            "realm": call(dr.get_realm_for_label, l),
            "display_type": call(dr.display_type, [l]),
            "source_domains": call(dr.get_source_domains, [l]),
            "bridge_class": {d: call(dr.classify_bridge_candidate, [l], d) for d in domains},
        }
    return {
        "per_domain": per_domain,
        "per_label": per_label,
        "global": {
            "bridge_source_kind_labels": call(dr.get_bridge_source_kind_labels),
            "discovery_label_string": call(dr.get_discovery_label_string),
            "bridge_label_string": call(dr.get_bridge_label_string),
            "visual_deny_all": call(dr.get_visual_deny_list),
            "backbone_all": unordered(call(dr.get_backbone_labels)),
            "bridge_target_domains": call(dr.get_bridge_target_domains),
        },
    }


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return f.read()


def baml_enums():
    # every .baml file (D-27 moved the enums into the generated ontology_enums.baml)
    import glob
    src = "\n".join(open(f, encoding="utf-8").read() for f in sorted(glob.glob(os.path.join(ROOT, "src/mcp_server/baml_src/*.baml"))))
    return {m.group(1): m.group(2).split() for m in re.finditer(r"enum\s+(\w+)\s*\{([^}]*)\}", src)}


def gateway_composition():
    # since M1 (2026-12-02) index.js reads the generated config/relationship_sets.json
    return json.loads(read("cortex-gateway/config/relationship_sets.json"))["COMPOSITION_RELATIONSHIPS"]


def entity_catalog_constants():
    tree = ast.parse(read("src/mcp_server/entity_catalog.py"))
    out = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if name.startswith("BRIDGE_REL_TYPES"):
                out[name] = ast.literal_eval(node.value)
    return out


def snapshot():
    return {
        "flag_ENABLE_DOCUMENT_DOMAIN": os.environ.get("ENABLE_DOCUMENT_DOMAIN", ""),
        "schema_guard": module_constants(sg),
        "domain_registry": module_constants(dr),
        "derived": derived(),
        "gateway_domain_manifests_json": json.loads(read("cortex-gateway/config/domain_manifests.json")),
        "baml_enums": baml_enums(),
        "gateway_composition_rels": gateway_composition(),
        "entity_catalog": entity_catalog_constants(),
    }


if __name__ == "__main__":
    print(json.dumps(snapshot(), indent=1, sort_keys=True))
