#!/usr/bin/env python3
"""Read-only check (direction-aware bridges design 2026-12-15 §3.2a, §11 step 1): every classified relationship type
(ontology/registry.yaml direction_roles.classification) is stored with a Person as SOURCE, never as target, because
person_work_items matches directed `(p)-[r]->(w)`. Exits 1 and lists any stored edge with a Person target.

Edges into a Person that are expected and not work: GROUNDED_TO, MENTIONS (not classified types), INTERVIEWED_BY is Person -> Person.

Usage:
  .venv/bin/python scripts/neo4j_diagnostics/check_person_edge_directions.py
"""
import os
import sys

from neo4j import READ_ACCESS
from _connection import get_driver

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "src", "mcp_server"))
import ontology_generated as og  # noqa: E402

CLASSIFIED = sorted(set(og.DIRECTION_ROLES["influencer"]["include"]) | set(og.DIRECTION_ROLES["influenced"]["exclude"])
                    | {"HOSTS", "GUEST_ON", "AUTHORED", "CO_AUTHORED", "CONTRIBUTED_TO", "CREATED", "HELD_ROLE", "LED",
                       "CURRENTLY_BUILDING", "WORKED_AT", "PARTICIPATED_IN", "FEATURE_GUEST", "HAS_SKILL",
                       "GRADUATED_FROM", "STUDIED_AT", "CERTIFIED_BY", "HAS_PORTFOLIO"})


def main():
    driver = get_driver()
    try:
      with driver.session(default_access_mode=READ_ACCESS) as s:   # READ access mode only
        rows = list(s.run(
            """
            MATCH (a)-[r]->(b:Person)
            WHERE type(r) IN $types AND NOT a:Person
            RETURN type(r) AS rel, labels(a)[0] AS source, count(*) AS n ORDER BY rel
            """, types=CLASSIFIED))
    finally:
        driver.close()
    for r in rows:
        print(f"Person is the TARGET of {r['rel']} from {r['source']}: {r['n']}")
    print("ok: no classified work type points at a Person" if not rows else "FAIL")
    return 1 if rows else 0


if __name__ == "__main__":
    sys.exit(main())
