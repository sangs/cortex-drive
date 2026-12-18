"""
Ontology Registry generator (D-22/D-23 P1, 2026-12-01).

Reads ontology/registry.yaml + ontology/domains/<id>.yaml (the SYSTEM core: one source of truth) and writes
src/mcp_server/ontology_generated.py (label / relationship sets, DOMAIN_MANIFESTS), which schema_guard.py and
domain_registry.py import under the same public names as before, and cortex-gateway/config/domain_manifests.json.
Adding a content domain = adding one domain file (pluggable, Invariant 14). Readers are unchanged; answers are unchanged
(tests/ontology/test_ontology_golden.py proves it).

    .venv/bin/python scripts/generate_ontology.py           write the generated file
    .venv/bin/python scripts/generate_ontology.py --check   exit 1 if the committed file is stale (CI drift check)

Deterministic: same registry → byte-identical output. YAML is read only here (build time); services read plain Python.
"""
import json
import os
import pprint
import re
import sys

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REGISTRY = os.path.join(ROOT, "ontology", "registry.yaml")
DOMAINS_DIR = os.path.join(ROOT, "ontology", "domains")
OUTPUT = os.path.join(ROOT, "src", "mcp_server", "ontology_generated.py")

SECTIONS = {"label_sets": "labels", "relationship_sets": "relationships"}   # section → item key
TOP_KEYS = {"version", "about", "gateway_manifest", "gateway_relationship_sets", "direction_roles", "baml_enums", "domains", *SECTIONS}   # "domains" is added by load()
DOMAIN_KEYS = {"id", "order", "notes", "manifest"}
DOMAIN_ID = re.compile(r"^[a-z][a-z_]*$")
GATEWAY_KEYS = {"description", "path", "domains", "fields", "comments", "extra_node_types"}
NAME = re.compile(r"^[A-Z][A-Z0-9_]*$")
LABEL = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")   # Neo4j labels may start with _ (__MetaContext__)
REL = re.compile(r"^[A-Z][A-Z0-9_]*$")


class RegistryError(ValueError):
    pass


def load(path=REGISTRY, domains_dir=DOMAINS_DIR):
    with open(path, encoding="utf-8") as f:
        doc = yaml.safe_load(f)
    domains = []
    for name in sorted(os.listdir(domains_dir)):
        if name.endswith(".yaml"):
            with open(os.path.join(domains_dir, name), encoding="utf-8") as f:
                domains.append(yaml.safe_load(f))
    doc["domains"] = sorted(domains, key=lambda d: d.get("order", 0))
    validate(doc)
    return doc


def label_sets(doc):
    return {name: body["labels"] for name, body in (doc.get("label_sets") or {}).items()}


def compose(spec, sets, where):
    """A node_set as written: either a list of labels, or {compose: [parts]} where a part is {labels: [...]} or
    {set: NAME} optionally with minus_set: NAME. Order and duplicates are kept exactly (callers may rely on them)."""
    if isinstance(spec, list):
        return list(spec)
    if not (isinstance(spec, dict) and set(spec) == {"compose"} and isinstance(spec["compose"], list)):
        raise RegistryError(f"{where}: node_set must be a list or {{compose: [...]}}")
    out = []
    for part in spec["compose"]:
        if set(part) == {"labels"}:
            out += list(part["labels"])
        elif set(part) in ({"set"}, {"set", "minus_set"}):
            if part["set"] not in sets or ("minus_set" in part and part["minus_set"] not in sets):
                raise RegistryError(f"{where}: unknown label set in {part}")
            minus = set(sets.get(part.get("minus_set"), []))
            out += [l for l in sets[part["set"]] if l not in minus]
        else:
            raise RegistryError(f"{where}: invalid compose part {part}")
    return out


def validate(doc):
    if not isinstance(doc, dict):
        raise RegistryError("registry must be a mapping")
    unknown = set(doc) - TOP_KEYS
    if unknown:
        raise RegistryError(f"unknown top-level keys: {sorted(unknown)}")
    if doc.get("version") != 1:
        raise RegistryError("version must be 1")
    seen = set()
    for section, item_key in SECTIONS.items():
        for name, body in (doc.get(section) or {}).items():
            if not NAME.match(name):
                raise RegistryError(f"{section}.{name}: name must be UPPER_SNAKE_CASE")
            if name in seen:
                raise RegistryError(f"{name}: defined twice")
            seen.add(name)
            if set(body) - {"description", "notes", item_key}:
                raise RegistryError(f"{section}.{name}: unknown keys {sorted(set(body) - {'description', 'notes', item_key})}")
            if "notes" in body and not (isinstance(body["notes"], list) and all(isinstance(x, str) for x in body["notes"])):
                raise RegistryError(f"{section}.{name}: 'notes' must be a list of strings")
            items = body.get(item_key)
            if not isinstance(items, list) or not items:
                raise RegistryError(f"{section}.{name}: '{item_key}' must be a non-empty list")
            pattern = LABEL if item_key == "labels" else REL
            for it in items:
                if not isinstance(it, str) or not pattern.match(it):
                    raise RegistryError(f"{section}.{name}: invalid {item_key[:-1]} {it!r}")
    sets = label_sets(doc)
    ids = set()
    for d in doc.get("domains") or []:
        if not isinstance(d, dict) or set(d) - DOMAIN_KEYS or not DOMAIN_ID.match(str(d.get("id", ""))):
            raise RegistryError(f"domain file: bad shape or id {d.get('id') if isinstance(d, dict) else d!r}")
        if d["id"] in ids:
            raise RegistryError(f"domain {d['id']}: defined twice")
        ids.add(d["id"])
        m = d.get("manifest")
        if not isinstance(m, dict) or "node_set" not in m:
            raise RegistryError(f"domain {d['id']}: manifest with node_set required")
        for l in compose(m["node_set"], sets, f"domain {d['id']}"):
            if not LABEL.match(l):
                raise RegistryError(f"domain {d['id']}: invalid label {l!r}")
    be = doc.get("baml_enums")
    if be is not None:
        if set(be) - {"description", "path", "enums"}:
            raise RegistryError(f"baml_enums: unknown keys {sorted(set(be) - {'description', 'path', 'enums'})}")
        rel = doc.get("relationship_sets") or {}
        for e in be.get("enums") or []:
            if not ({"name", "set", "write_set"} <= set(e) <= {"name", "set", "write_set", "prompt_rules"}) \
                    or not re.fullmatch(r"[A-Z][A-Za-z0-9]*", str(e.get("name", ""))):
                raise RegistryError(f"baml_enums: bad entry {e}")
            for k in ("set", "write_set"):
                if e[k] not in rel:
                    raise RegistryError(f"baml_enums {e['name']}: unknown set {e[k]}")
            extra = [r for r in rel[e["set"]]["relationships"] if r not in rel[e["write_set"]]["relationships"]]
            if extra:   # the model may only output names the ingestion code knows how to write (D-27)
                raise RegistryError(f"baml_enums {e['name']}: {extra} not in {e['write_set']}")
            pr = e.get("prompt_rules")
            if pr is not None:   # prompt text listing relationships must name only enum members (D-27 B2)
                if set(pr) != {"template", "rules"} or not re.fullmatch(r"[A-Z][A-Za-z0-9]*", str(pr.get("template", ""))):
                    raise RegistryError(f"baml_enums {e['name']}: bad prompt_rules")
                for r in pr["rules"] or []:
                    if not ({"name", "ends"} <= set(r) <= {"name", "ends", "ask"}):
                        raise RegistryError(f"baml_enums {e['name']}: bad prompt rule {r}")
                    if r["name"] not in rel[e["set"]]["relationships"]:
                        raise RegistryError(f"baml_enums {e['name']}: prompt rule {r['name']} not in {e['set']}")
    gr = doc.get("gateway_relationship_sets")
    if gr is not None:
        if set(gr) - {"description", "path", "sets"}:
            raise RegistryError(f"gateway_relationship_sets: unknown keys {sorted(set(gr) - {'description', 'path', 'sets'})}")
        bad = [n for n in gr.get("sets", []) if n not in (doc.get("relationship_sets") or {})]
        if bad:
            raise RegistryError(f"gateway_relationship_sets: unknown sets {bad}")
    validate_direction_roles(doc)
    g = doc.get("gateway_manifest")
    if g is not None:
        if set(g) - GATEWAY_KEYS:
            raise RegistryError(f"gateway_manifest: unknown keys {sorted(set(g) - GATEWAY_KEYS)}")
        missing = [d for d in g.get("domains", []) if d not in ids]
        if missing:
            raise RegistryError(f"gateway_manifest: unknown domains {missing}")


DIRECTION_ROLE_NAMES = ("influencer", "influenced", "ignored")


def resolve_direction_roles(doc):
    """DIRECTION_ROLES as the services read it: {role: {include|exclude: [relationship types]}} (sets expanded)."""
    dr = doc["direction_roles"]
    rel = doc["relationship_sets"]

    def expand(names, where):
        out = []
        for n in ([names] if isinstance(names, str) else names):
            if n not in rel:   # an unknown set name never becomes an empty set (fail loudly)
                raise RegistryError(f"direction_roles.{where}: unknown relationship set {n!r}")
            out += [r for r in rel[n]["relationships"] if r not in out]
        return out

    roles = {}
    for role, spec in dr["roles"].items():
        roles[role] = {key: expand(spec[key], role) for key in spec}
    return roles


def person_outgoing_types(doc):
    """Relationship types that leave a Person in the ontology: BAML prompt rules written 'Person -> ...' plus the
    sets that name person-sourced relations (career walk, own work, consumption)."""
    found = set()
    for e in (doc.get("baml_enums") or {}).get("enums") or []:
        for r in (e.get("prompt_rules") or {}).get("rules") or []:
            if str(r["ends"]).startswith("Person ->"):
                found.add(r["name"])
    rel = doc["relationship_sets"]
    for name in ("CAREER_PUBLIC_FROM_PERSON_RELATIONSHIPS", "OWN_WORK_RELATIONSHIPS", "CONSUMPTION_RELATIONSHIPS"):
        found.update(rel[name]["relationships"])
    return found


def validate_direction_roles(doc):
    dr = doc.get("direction_roles")
    if dr is None:
        return
    if set(dr) - {"description", "roles", "classification"} or set(dr.get("roles", {})) != {"influencer", "influenced"}:
        raise RegistryError("direction_roles: needs roles influencer and influenced (and description, classification)")
    for role, spec in dr["roles"].items():
        if set(spec) not in ({"include"}, {"exclude"}):
            raise RegistryError(f"direction_roles.{role}: exactly one of include / exclude")
    roles = resolve_direction_roles(doc)
    cls = dr.get("classification") or {}
    bad = {t: c for t, c in cls.items() if c not in DIRECTION_ROLE_NAMES or not REL.match(t)}
    if bad:
        raise RegistryError(f"direction_roles.classification: invalid entries {bad}")
    missing = sorted(person_outgoing_types(doc) - set(cls))
    if missing:
        raise RegistryError(f"direction_roles.classification: unclassified relationship types leaving a Person: {missing}")
    for t, c in cls.items():   # the table must agree with the role definitions (one definition, no drift)
        in_influencer = t in roles["influencer"]["include"]
        in_excluded = t in roles["influenced"]["exclude"]
        expected = "influencer" if in_influencer else ("ignored" if in_excluded else "influenced")
        if c != expected:
            raise RegistryError(f"direction_roles.classification: {t} is {c} but the role definitions make it {expected}")


def manifests(doc):
    sets = label_sets(doc)
    out = {}
    for d in doc["domains"]:
        m = dict(d["manifest"])
        m["node_set"] = compose(m["node_set"], sets, f"domain {d['id']}")
        out[d["id"]] = m
    return out


def render_gateway_json(doc):
    """The gateway's copy (cortex-gateway/config/domain_manifests.json), byte-compatible with the hand-kept file."""
    g = doc["gateway_manifest"]
    sets = label_sets(doc)
    man = manifests(doc)
    out = {}
    for d in g["domains"]:
        m = man[d]
        entry = {}
        for field in g["fields"]:
            if field == "node_types":
                extra = compose({"compose": g.get("extra_node_types", {}).get(d, [])}, sets, f"gateway {d}")
                entry[field] = list(dict.fromkeys(m["node_set"] + extra))
            elif field == "_comment":
                if d in (g.get("comments") or {}):
                    entry[field] = g["comments"][d]
            elif field in m:
                entry[field] = m[field]
        out[d] = entry
    return json.dumps(out, indent=2) + "\n"


def render(doc):
    lines = [
        '"""GENERATED by scripts/generate_ontology.py from ontology/registry.yaml. Do not edit by hand.',
        "",
        "Edit the registry, run the generator, and review tests/ontology/golden_ontology_snapshot.json (D-22/D-23 P1).",
        '"""',
        "",
    ]
    for section, item_key in SECTIONS.items():
        lines.append(f"# --- {section} ---")
        for name, body in (doc.get(section) or {}).items():
            lines.append(f"# {body.get('description', '').strip()}")
            for note in body.get("notes") or []:   # history kept with the values (moved from schema_guard.py comments)
                lines.append(f"#   - {note}")
            items = body[item_key]
            lines.append(f"{name} = [")
            for it in items:
                lines.append(f"    {it!r},")
            lines.append("]")
            lines.append("")
    if doc.get("direction_roles"):
        lines.append("# --- direction_roles (who influences whom; design 2026-12-15 §3.2) ---")
        lines.append("DIRECTION_ROLES = " + pprint.pformat(resolve_direction_roles(doc), sort_dicts=False, width=110))
        lines.append("")
    if doc.get("domains"):
        lines.append("# --- domain manifests (ontology/domains/<id>.yaml; node_set compositions expanded) ---")
        for d in doc["domains"]:
            for note in d.get("notes") or []:
                lines.append(f"#   [{d['id']}] {note}")
        lines.append("DOMAIN_MANIFESTS = " + pprint.pformat(manifests(doc), sort_dicts=False, width=110))
        lines.append("")
    return "\n".join(lines).rstrip("\n") + "\n"


def render_baml_enums(doc):
    """BAML enums the extraction schemas refer to by name (extract.baml, web_extract.baml, document_extract.baml)."""
    be, rel = doc["baml_enums"], doc["relationship_sets"]
    lines = ["// GENERATED by scripts/generate_ontology.py from ontology/registry.yaml (baml_enums). Do not edit by hand.",
             "// Edit the registry, run the generator, then `baml-cli generate --from baml_src` (D-27).", ""]
    for e in be["enums"]:
        lines.append(f"// {rel[e['set']]['description'].strip()}")
        lines.append(f"enum {e['name']} {{")
        lines += [f"  {r}" for r in rel[e["set"]]["relationships"]]
        lines += ["}", ""]
        pr = e.get("prompt_rules")
        if pr:
            lines.append(f"// Relationship rules text for the prompt that uses {e['name']}; names checked against it.")
            lines.append(f'template_string {pr["template"]}() #"')
            lines += [f"  - {r['name']} ({r['ends']})" + (f": {r['ask']}" if r.get("ask") else "") for r in pr["rules"]]
            lines += ['"#', ""]
    return "\n".join(lines).rstrip("\n") + "\n"


def outputs(doc):
    out = {OUTPUT: render(doc)}
    if doc.get("baml_enums"):
        out[os.path.join(ROOT, doc["baml_enums"]["path"])] = render_baml_enums(doc)
    gr = doc.get("gateway_relationship_sets")
    if gr:
        rel = doc["relationship_sets"]
        sets = {n: rel[n]["relationships"] for n in gr["sets"]}
        if doc.get("direction_roles"):
            sets["DIRECTION_ROLES"] = resolve_direction_roles(doc)
        out[os.path.join(ROOT, gr["path"])] = json.dumps(sets, indent=2) + "\n"
    if doc.get("gateway_manifest"):
        out[os.path.join(ROOT, doc["gateway_manifest"]["path"])] = render_gateway_json(doc)
    return out


def main(argv):
    files = outputs(load())
    if "--check" in argv:
        stale = [p for p, text in files.items()
                 if (open(p, encoding="utf-8").read() if os.path.exists(p) else "") != text]
        for p in stale:
            print(f"{os.path.relpath(p, ROOT)} is stale: run scripts/generate_ontology.py", file=sys.stderr)
        if stale:
            return 1
        print("generated ontology files are up to date")
        return 0
    for p, text in files.items():
        with open(p, "w", encoding="utf-8") as f:
            f.write(text)
        print(f"wrote {os.path.relpath(p, ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
