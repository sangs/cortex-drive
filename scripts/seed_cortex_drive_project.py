#!/usr/bin/env python3
"""
seed_cortex_drive_project.py — Seeds the Cortex-Drive Project node in Neo4j.

Why this is needed (Fix #8 from gap analysis):
  Q3 ("How did Sangeetha's thought leadership influence Cortex-Drive?") requires a
  Project node named "Cortex-Drive" that is connected to Technology/Concept anchors.
  The virtual bridge discovery (connect_knowledge_on_demand) traverses:

      (ThoughtLeadership)-[:DISCUSSES]->(Technology)<-[:USES_TOOL]-(Project {name: "Cortex-Drive"})

  Without this node, Q3 has no anchor and the bridge query returns empty.
  Seeding it once is sufficient — subsequent runs are idempotent (MERGE).

Reference: federated_memory_architecture.md — "The bridge to ThoughtLeadership comes from
  shared technology nodes. The Project node IS the metadata catalog anchor."
"""

import os
import sys
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), '../src/mcp_server'))
from neo4j_connection import create_driver  # noqa: E402 — the one driver factory (S2-79)
import os as _d37_os, sys as _d37_sys  # D-37: the shared env loader lives in src/mcp_server
_d37_dir = _d37_os.path.join(_d37_os.path.dirname(_d37_os.path.abspath(__file__)), '..', 'src', 'mcp_server')
_d37_sys.path.append(_d37_dir) if _d37_dir not in _d37_sys.path else None
from local_env import load_dotenv  # noqa: E402  (.env + Secret Manager, local only)

load_dotenv('.env', override=True)

NEO4J_URI = os.getenv("NEO4J_URI")
NEO4J_USERNAME = os.getenv("NEO4J_USERNAME", "neo4j")
NEO4J_PASSWORD = os.getenv("NEO4J_PASSWORD")
TENANT_ID = os.getenv("TENANT_ID")
OWNER_USER_ID = os.getenv("OWNER_USER_ID")

if not all([NEO4J_URI, NEO4J_PASSWORD, TENANT_ID]):
    print("ERROR: NEO4J_URI, NEO4J_PASSWORD, and TENANT_ID must be set in .env")
    sys.exit(1)
if not OWNER_USER_ID or not OWNER_USER_ID.startswith("user_"):
    print("ERROR: OWNER_USER_ID must be set in .env and start with 'user_'")
    sys.exit(1)

CYPHER_QUERIES = [
    # 1. Core Project node — stamp owner_id so the security clause in _get_security_clause()
    # passes for both the :Startup:Project node from seed_resume_graph.py and any bare
    # :Project node this script may have created out-of-order (AP-13 guard).
    ("""
    MERGE (p:Startup {name: "Cortex-Drive"})
    ON CREATE SET
        p.type = "Project",
        p.description = "AI-powered enterprise knowledge graph with zero-trust ReBAC, MCP orchestration, and virtual cross-domain bridge discovery.",
        p.status = "Active",
        p.url = "https://github.com/sangeethavijayl/cortex-drive",
        p.created_at = datetime()
    ON MATCH SET
        p.type = "Project",
        p.status = "Active"
    SET p:Project, p.owner_id = $owner_id
    RETURN p.name AS name
    """, "Cortex-Drive Project node (AP-13-safe: merges with canonical :Startup:Project)"),

    # 2. Link to Person (identity anchor — enables direct graph traversal from Sangeetha)
    ("""
    MATCH (person:Person {tenant_id: $tenant_id})
    WHERE toLower(person.name) CONTAINS "sangeetha"
    MATCH (p:Project {name: "Cortex-Drive", tenant_id: $tenant_id})
    MERGE (person)-[:CREATED]->(p)
    RETURN person.name AS person, p.name AS project
    """, "Person → Project relationship"),

    # 3. Technology anchor nodes (shared with ThoughtLeadership articles for Q3 bridge)
    # CRITICAL: Do NOT include tenant_id in the MERGE key. Technology nodes are SYSTEM-tier
    # semantic primitives — they must match the globally-visible SYSTEM nodes seeded by
    # seed_resume_graph.py. Adding tenant_id creates org-tenant duplicates that break
    # connect_knowledge_on_demand bridge discovery (sharedAnchor comparison fails).
    ("""
    UNWIND [
        "Neo4j", "Graph Databases", "LLM", "MCP", "Vector Search",
        "AI Agent", "FastAPI", "TypeScript", "Zero Trust Architecture",
        "Knowledge Graph", "Retrieval-Augmented Generation",
        "Governance", "Explainability", "AI Architecture"
    ] AS tech
    MERGE (t:Technology {name: tech})
    ON CREATE SET t.type = "Technology", t.tenant_id = 'SYSTEM', t.owner_id = 'user_SYSTEM_ADMIN'
    WITH t, tech
    MATCH (p:Project {name: "Cortex-Drive", tenant_id: $tenant_id})
    MERGE (p)-[:USES_TOOL]->(t)
    RETURN count(t) AS technologies_linked
    """, "Technology anchor links"),

    # 4. Concept anchor nodes (broader concepts that bridge to InfoQ/ThoughtLeadership content)
    # Same SYSTEM-tier rule as Technology nodes above — name-only MERGE key.
    ("""
    UNWIND [
        "AI Architecture", "Graph UX", "Metadata Orchestration",
        "Enterprise Knowledge Management", "Federated Identity",
        "Progressive Disclosure", "Semantic Search"
    ] AS concept
    MERGE (c:Concept {name: concept})
    ON CREATE SET c.type = "Concept", c.tenant_id = 'SYSTEM', c.owner_id = 'user_SYSTEM_ADMIN'
    WITH c, concept
    MATCH (p:Project {name: "Cortex-Drive", tenant_id: $tenant_id})
    MERGE (p)-[:DISCUSSES]->(c)
    RETURN count(c) AS concepts_linked
    """, "Concept anchor links"),

    # 5. IS_A taxonomy relationships — enables Tier 2 (taxonomy-expanded) bridge discovery.
    #    "AI Agent" IS_A child of "AI Architecture" — resolves the semantic gap where
    #    ThoughtLeadership tags "AI" but Cortex-Drive tags "AI Agent".
    ("""
    UNWIND [
        {child: "AI Agent", parent: "AI Architecture"},
        {child: "Graph UX", parent: "Graph Databases"},
        {child: "Retrieval-Augmented Generation", parent: "AI Architecture"},
        {child: "Semantic Search", parent: "Vector Search"},
        {child: "Federated Identity", parent: "Zero Trust Architecture"}
    ] AS rel
    MERGE (child:Concept {name: rel.child})
    ON CREATE SET child.type = "Concept", child.tenant_id = 'SYSTEM', child.owner_id = 'user_SYSTEM_ADMIN'
    MERGE (parent:Concept {name: rel.parent})
    ON CREATE SET parent.type = "Concept", parent.tenant_id = 'SYSTEM', parent.owner_id = 'user_SYSTEM_ADMIN'
    MERGE (child)-[:IS_A]->(parent)
    RETURN count(*) AS taxonomy_edges_created
    """, "IS_A taxonomy expansion edges"),

    # 6. Verify the bridge path is traversable (dry run)
    ("""
    MATCH path = (tl:ThoughtLeadership {tenant_id: $tenant_id})
                 -[:DISCUSSES|MENTIONS|HAS_TOPIC*1..2]->(anchor)
                 <-[:USES_TOOL|DISCUSSES*1..1]-(p:Project {name: "Cortex-Drive", tenant_id: $tenant_id})
    RETURN tl.name AS thought_leadership, anchor.name AS shared_anchor, p.name AS project
    LIMIT 5
    """, "Bridge path verification"),
]


def run():
    driver = create_driver()
    print(f"Connected to Neo4j at {NEO4J_URI}")
    print(f"Tenant: {TENANT_ID}\n")

    with driver.session() as session:
        for cypher, label in CYPHER_QUERIES:
            print(f"  Running: {label}...")
            try:
                result = session.run(cypher, tenant_id=TENANT_ID, owner_id=OWNER_USER_ID)
                records = result.data()
                if records:
                    for r in records:
                        print(f"    → {r}")
                else:
                    print("    → (no records returned — MERGE was idempotent)")
            except Exception as e:
                print(f"    ERROR: {e}")
            print()

        # Stamp stable node_id on any node that lacks one (idempotent)
        print("  Running: node_id backfill...")
        session.run("MATCH (n) WHERE n.node_id IS NULL SET n.node_id = randomUUID()")
        print("    → done")

    driver.close()
    print("Done. Cortex-Drive project node seeded.")
    print("\nNext: ask 'How did Sangeetha thought leadership influence Cortex-Drive?'")
    print("The bridge query will traverse: ThoughtLeadership → Technology ← Project(Cortex-Drive)")


if __name__ == "__main__":
    # Retired 2026-11-10 (vocabulary review): absorbed into seed_resume_graph.py §3b long ago, and its tool list
    # (Governance, Explainability, AI Architecture as Technologies) is the modelling the review corrected.
    # Running it would re-add those links. Use seed_resume_graph.py.
    sys.exit("seed_cortex_drive_project.py is retired: use scripts/seed_resume_graph.py (§3b).")

# Original entry point kept below for reference only (unreachable).
if False:  # noqa: SIM108
        run()
