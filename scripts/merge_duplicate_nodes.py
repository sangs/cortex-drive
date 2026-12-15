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
import sys

sys.path.insert(0, "src/mcp_server")
import local_env  # noqa: E402

local_env.load_dotenv()
from neo4j_connection import create_driver  # noqa: E402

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
    steps = []
    new_props = {k: v for k, v in dp.items() if k not in kp and k != "node_id"}
    if new_props:
        steps.append(("props", new_props))
    kept = rels(tx, keep)
    for r in rels(tx, drop):
        steps.append(("move", r))
    for old, new in retype.items():
        for r in kept:
            if r["t"] == old:
                steps.append(("retype", r, new))
    return steps, kept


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
           f"MERGE {pattern} SET r += $props", keep=keep, mid=mid, props=props)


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
            expected = {(r["t"] if r["t"] not in retype else retype[r["t"]], r["out"], r["mid"]) for r in kept}
            expected |= {(s[1]["t"], s[1]["out"], s[1]["mid"]) for s in steps if s[0] == "move"}
            apply(tx, a.keep, a.drop, steps)
            got = {(r["t"], r["out"], r["mid"]) for r in rels(tx, a.keep)}
            missing = expected - got
            if missing or tx.run("MATCH (d {node_id: $d}) RETURN count(d) AS c", d=a.drop).single()["c"]:
                tx.rollback()
                sys.exit(f"ROLLED BACK — read-back mismatch: {missing}")
            tx.commit()
            print(f"committed; kept node has {len(got)} relationships")
        except BaseException:
            if not tx.closed():
                tx.rollback()
            raise
    drv.close()


if __name__ == "__main__":
    main()
