#!/usr/bin/env python3
"""
ARCHIVED 2026-12-02 (D-25). Kept for reference only: do not run as part of any workflow.

What it was: a pre-reseed reset of the career (resume) graph, used with scripts/seed_resume_graph.py (since
2026-04-02, commit 39616ec). It deleted career node types for one tenant so the seeder could rebuild them.

Why archived:
  - Its first version deleted EVERY ReferenceLink of the tenant, including the podcast episodes' reference links
    (loaded 2026-03-11 from episode_data/episode_input*.json), which were never recreated (D-25, decision-log.md).
  - It defaulted to the old April tenant and had no dry run.
  - Since 2026-10-26 the founder's career graph is PUBLIC (Invariant 9), so a per-tenant reset no longer matches
    how career data is stored; it would hit organization notes and links instead.

If a reset is ever needed again, write a new, reviewed script. This version is scoped as a reference:
  - deletes only CAREER_RESET_LABELS nodes of the named tenant;
  - deletes a ReferenceLink only if every node linking to it (HAS_REFERENCE / HAS_REFERENCE_LINK) is one of those
    career nodes, so podcast, website and document links are never touched;
  - refuses SYSTEM / PUBLIC, needs --tenant, runs as a dry run unless --apply, and refuses to run at all without
    --i-understand-this-is-archived.
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../src/mcp_server"))

# Career node types this reset rebuilt (from the original script; ReferenceLink handled separately below).
CAREER_RESET_LABELS = ["Project", "Hackathon", "ThoughtLeadership", "Category", "Role", "Achievement", "Outcome",
                       "PreparatoryNote"]
REFERENCE_LINK_RELS = ["HAS_REFERENCE", "HAS_REFERENCE_LINK"]
PROTECTED_TIERS = {"SYSTEM", "PUBLIC"}
ARCHIVE_FLAG = "--i-understand-this-is-archived"

CAREER_NODES = "(n) WHERE n.tenant_id = $tenant AND any(l IN labels(n) WHERE l IN $labels)"
CAREER_ONLY_LINKS = """
MATCH (r:ReferenceLink {tenant_id: $tenant})
WHERE EXISTS { (r)<-[rel]-() WHERE type(rel) IN $link_rels }
  AND ALL(p IN [(r)<-[rel]-(x) WHERE type(rel) IN $link_rels | x]
          WHERE any(l IN labels(p) WHERE l IN $labels))
"""


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tenant", required=True)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument(ARCHIVE_FLAG, dest="unlocked", action="store_true")
    a = ap.parse_args(argv)
    if not a.unlocked:
        sys.exit(f"archived script: refusing to run without {ARCHIVE_FLAG} (see the docstring and D-25)")
    if a.tenant in PROTECTED_TIERS:
        sys.exit(f"refusing to touch tier {a.tenant}")

    from dotenv import load_dotenv
    load_dotenv()
    from neo4j_connection import create_driver

    params = {"tenant": a.tenant, "labels": CAREER_RESET_LABELS, "link_rels": REFERENCE_LINK_RELS}
    with create_driver() as d, d.session() as s:
        nodes = s.run(f"MATCH {CAREER_NODES} RETURN count(n) AS c", **params).single()["c"]
        links = s.run(CAREER_ONLY_LINKS + " RETURN count(r) AS c", **params).single()["c"]
        print(f"tenant {a.tenant}: {nodes} career nodes, {links} career-only reference links")
        if not a.apply:
            print("dry run: nothing deleted (pass --apply to delete)")
            return 0
        # Links first: once their career parents are gone they can no longer be recognised as career-only.
        s.run(CAREER_ONLY_LINKS + " DETACH DELETE r", **params)
        s.run(f"MATCH {CAREER_NODES} DETACH DELETE n", **params)
        print(f"deleted {links} reference links and {nodes} career nodes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
