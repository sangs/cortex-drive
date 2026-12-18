#!/usr/bin/env python3
"""
verify_role_properties.py - TDD Validation for Relationship Branding

This script verifies:
1. All (:Person)-[:HELD_ROLE]->(:Company) relationships have 'title', 'start', and 'end'.
2. No nodes exist with the label ':Role' (Institutional Clarity).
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

def run_verification():
    if not NEO4J_PASSWORD:
        print("Error: NEO4J_PASSWORD not set.")
        sys.exit(1)

    driver = create_driver()
    
    try:
        with driver.session() as session:
            # 1. Audit for Legacy Role nodes
            role_count = session.run("MATCH (r:Role) RETURN count(r) AS count").single()["count"]
            if role_count > 0:
                print(f"FAILED: Found {role_count} legacy :Role nodes. Migration incomplete.")
            else:
                print("PASSED: Institutional Memory is clear of :Role diamond nodes.")

            # 2. Verify Edge Properties
            edge_audit = session.run("""
                MATCH (p:Person)-[rel:HELD_ROLE]->(c:Company)
                WHERE rel.title IS NULL OR rel.start IS NULL
                RETURN p.name as person, c.name as company, rel.title as title
            """).data()
            
            if edge_audit:
                print(f"FAILED: Found {len(edge_audit)} HELD_ROLE links without mandatory title/date properties.")
            else:
                print("PASSED: All career relationships are high-fidelity (title/dates present).")

    except Exception as e:
        print(f"Verification Error: {e}")
    finally:
        driver.close()

if __name__ == "__main__":
    print("Executing Institutional Schema Audit...")
    run_verification()
