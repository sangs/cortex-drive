import os
import json
import argparse
from typing import List, Dict, Any
from neo4j_connection import get_driver, close_driver
from local_env import load_dotenv  # D-37: .env + Secret Manager (local only)
from schema_guard import (
    CORTEX_DRIVE_NODES, 
    PROJECT_GRAPH_NODES,
    SYSTEM_NODES,
    CORTEX_DRIVE_RELATIONSHIPS,
    PROJECT_GRAPH_RELATIONSHIPS
)

load_dotenv()

class ModelAuditor:
    """
    Audit and Cleanup tool for CortexDrive Neo4j database.
    Ensures data follows the schema guardrails and multi-tenancy rules.
    """

    CORE_LABELS = CORTEX_DRIVE_NODES + PROJECT_GRAPH_NODES + SYSTEM_NODES
    CORE_RELATIONSHIPS = CORTEX_DRIVE_RELATIONSHIPS + PROJECT_GRAPH_RELATIONSHIPS

    def __init__(self):
        if not all(os.environ.get(k) for k in ("NEO4J_URI", "NEO4J_USERNAME", "NEO4J_PASSWORD")):
            raise ValueError("Missing Neo4j environment variables in .env")
        self.driver = get_driver()   # neo4j_connection (S2-79)

    def close(self):
        close_driver()

    def run_audit(self) -> Dict[str, Any]:
        """Runs discovery queries to find malformed data."""
        report = {
            "missing_tenant": [],
            "illegal_labels": [],
            "illegal_relationships": [],
            "orphaned_chunks": 0
        }

        with self.driver.session() as session:
            # 1. Missing Tenant
            print("Auditing missing tenant_id...")
            q1 = "MATCH (n) WHERE n.tenant_id IS NULL OR n.tenant_id = '' RETURN labels(n) as Label, count(n) as Count"
            result = session.run(q1)
            report["missing_tenant"] = [dict(record) for record in result]

            # 2. Illegal Labels
            print("Auditing illegal labels...")
            q2 = """
            MATCH (n) 
            WHERE NOT any(label IN labels(n) WHERE label IN $core_labels)
            RETURN labels(n) as Labels, count(n) as Count
            """
            result = session.run(q2, core_labels=self.CORE_LABELS)
            report["illegal_labels"] = [dict(record) for record in result]

            # 3. Illegal Relationships
            print("Auditing illegal relationships...")
            q3 = """
            MATCH ()-[r]->()
            WHERE NOT type(r) IN $core_rels
            RETURN type(r) as Type, count(r) as Count
            """
            result = session.run(q3, core_rels=self.CORE_RELATIONSHIPS)
            report["illegal_relationships"] = [dict(record) for record in result]

            # 4. Orphaned Chunks
            print("Auditing orphaned chunks...")
            q4 = "MATCH (c:Chunk) WHERE NOT (c)<-[:CONTAINS]-(:Source) RETURN count(c) as Count"
            report["orphaned_chunks"] = session.run(q4).single()["Count"]

        return report

    # cleanup_missing_tenant removed (D-29, 2026-12-03): unscoped SET tenant_id on every node lacking one (AP-14).
    # purge_illegal_nodes / purge_illegal_relationships removed (D-29, 2026-12-03): unscoped deletes of every node and
    # relationship not on a partial keep-list (no website/document types, no HAS_REFERENCE). See git history.


def main():
    parser = argparse.ArgumentParser(description="CortexDrive Neo4j Auditor")
    parser.add_argument("--mode", choices=["audit"], default="audit")
    
    args = parser.parse_args()
    auditor = ModelAuditor()
    

    try:
        if args.mode == "audit":
            report = auditor.run_audit()
            print("\n--- AUDIT REPORT ---")
            print(json.dumps(report, indent=2))

    finally:
        auditor.close()

if __name__ == "__main__":
    main()
