"""Merge a duplicate node into a kept node without losing data (owner-approved curation, 2026-12-15).

    .venv/bin/python scripts/merge_duplicate_nodes.py --keep <node_id> --drop <node_id> \
        [--retype OLD=NEW] [--apply]

- Every relationship of the dropped node is re-created on the kept node (same type, direction, properties),
  unless the kept node already has an identical one (same type, direction, other end): then the properties are merged.
- Properties the kept node lacks are copied from the dropped node; existing values are never overwritten.
- --retype OLD=NEW renames the kept node's OLD relationships to NEW, keeping their properties (merged into an
  existing NEW relationship to the same node if one exists).
- Dry run by default; --apply runs in ONE transaction, then reads back and fails loudly if any relationship is missing.
- Refuses nodes in different tenants or with different labels.
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "mcp_server"))
import local_env  # noqa: E402

local_env.load_dotenv()
from neo4j_connection import create_driver  # noqa: E402
import ontology_generated  # noqa: E402

# Every relationship type the ontology defines (union of its *_RELATIONSHIPS lists): --retype may only target these.
ONTOLOGY_RELATIONSHIPS = {t for k, v in vars(ontology_generated).items() if k.endswith("_RELATIONSHIPS") and isinstance(v, list) for t in v}

# Only tiers that cannot carry shares (Invariant 9: SYSTEM/PUBLIC are not shareable), so no Permify tuple is orphaned.
MERGEABLE_TIERS = {"PUBLIC", "SYSTEM"}
REL_NAME = re.compile(r"^[A-Z][A-Z0-9_]*$")

REL_QUERY = """
MATCH (n {node_id: $id})-[r]-(m)
RETURN elementId(r) AS rid, type(r) AS t, startNode(r) = n AS out, elementId(m) AS mid,
       coalesce(m.name, m.node_id) AS mname, properties(r) AS props
"""


def node(tx, nid):
    rec = tx.run("MATCH (n {node_id: $id}) RETURN labels(n) AS l, properties(n) AS p", id=nid).single()
    if rec is None:
        sys.exit(f"node {nid} not found")
    return set(rec["l"]), {k: v for k, v in rec["p"].items()}


def rels(tx, nid):
    return [dict(r) for r in tx.run(REL_QUERY, id=nid)]


def plan(tx, keep, drop, retype):
    kl, kp = node(tx, keep)
    dl, dp = node(tx, drop)
    if kp.get("tenant_id") != dp.get("tenant_id") or kl != dl:
        sys.exit(f"refused: tenant/labels differ ({kp.get('tenant_id')} {kl} vs {dp.get('tenant_id')} {dl})")
    if kp.get("tenant_id") not in MERGEABLE_TIERS:
        sys.exit("refused: org-tenant nodes may carry shares (Permify tuples); merge them through share_access (AP-31)")
    steps = []
    new_props = {k: v for k, v in dp.items() if k not in kp and k != "node_id"}
    if new_props:
        steps.append(("props", new_props))
    pair = {kp_eid(tx, keep), kp_eid(tx, drop)}
    kept = [r for r in rels(tx, keep) if r["mid"] not in pair]      # a link between the two duplicates is dropped
    for r in rels(tx, drop):
        if r["mid"] in pair:
            continue
        steps.append(("move", dict(r, t=retype.get(r["t"], r["t"]))))   # moved relationships are retyped too
    for old, new in retype.items():
        for r in kept:
            if r["t"] == old:
                steps.append(("retype", r, new))
    return steps, kept


def kp_eid(tx, nid):
    return tx.run("MATCH (n {node_id: $id}) RETURN elementId(n) AS e", id=nid).single()["e"]


def describe(steps):
    for s in steps:
        if s[0] == "props":
            print(f"  copy properties: {sorted(s[1])}")
        elif s[0] == "move":
            r = s[1]
            print(f"  move {'->' if r['out'] else '<-'} {r['t']} {r['mname']} {r['props'] or ''}")
        else:
            r = s[1]
            print(f"  retype {'->' if r['out'] else '<-'} {r['t']} {r['mname']} -> {s[2]} {r['props'] or ''}")


def merge_rel(tx, keep, t, out, mid, props):
    pattern = "(k)-[r:`%s`]->(m)" % t if out else "(k)<-[r:`%s`]-(m)" % t
    tx.run(f"MATCH (k {{node_id: $keep}}), (m) WHERE elementId(m) = $mid "
           f"MERGE {pattern} "
           f"WITH r, [k IN keys($props) WHERE r[k] IS NULL] AS missing "     # never overwrite an existing value
           f"FOREACH (k IN missing | SET r += apoc.map.fromPairs([[k, $props[k]]]))", keep=keep, mid=mid, props=props)


def apply(tx, keep, drop, steps):
    for s in steps:
        if s[0] == "props":
            tx.run("MATCH (k {node_id: $keep}) SET k += $p", keep=keep, p=s[1])
        elif s[0] == "move":
            r = s[1]
            merge_rel(tx, keep, r["t"], r["out"], r["mid"], r["props"])
        else:
            r, new = s[1], s[2]
            merge_rel(tx, keep, new, r["out"], r["mid"], r["props"])
            tx.run("MATCH ()-[r]-() WHERE elementId(r) = $rid DELETE r", rid=r["rid"])
    tx.run("MATCH (d {node_id: $drop}) DETACH DELETE d", drop=drop)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", required=True)
    ap.add_argument("--drop", required=True)
    ap.add_argument("--retype", action="append", default=[])
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    retype = dict(x.split("=", 1) for x in a.retype)
    for new in retype.values():
        if not REL_NAME.match(new) or new not in ONTOLOGY_RELATIONSHIPS:
            sys.exit(f"refused: {new} is not a relationship type in the ontology")
    drv = create_driver()
    with drv.session() as s:
        tx = s.begin_transaction()
        try:
            steps, kept = plan(tx, a.keep, a.drop, retype)
            print(f"keep {a.keep}  drop {a.drop}  ({'APPLY' if a.apply else 'DRY RUN'})")
            describe(steps)
            if not a.apply:
                tx.rollback()
                return
            expected = {(retype.get(r["t"], r["t"]), r["out"], r["mid"]) for r in kept}
            expected |= {(s[1]["t"], s[1]["out"], s[1]["mid"]) for s in steps if s[0] == "move"}
            apply(tx, a.keep, a.drop, steps)
            got = {(r["t"], r["out"], r["mid"]) for r in rels(tx, a.keep)}
            missing = expected - got
            if missing or tx.run("MATCH (d {node_id: $d}) RETURN count(d) AS c", d=a.drop).single()["c"]:
                tx.rollback()
                sys.exit(f"ROLLED BACK — read-back mismatch: {missing}")
            tx.commit()
            print(f"committed; kept node has {len(got)} relationships")
            print("NEXT: regenerate the entity catalog and bump entcat_version (AP-30), then clear the query cache (AP-22)")
        except BaseException:
            if not tx.closed():
                tx.rollback()
            raise
    drv.close()


if __name__ == "__main__":
    main()
