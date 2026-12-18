import os
import sys
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), '../../src/mcp_server'))
from neo4j_connection import create_driver  # the one driver factory (S2-79)
import os as _d37_os, sys as _d37_sys  # D-37: the shared env loader lives in src/mcp_server
_d37_dir = _d37_os.path.join(_d37_os.path.dirname(_d37_os.path.abspath(__file__)), '..', '..', 'src', 'mcp_server')
_d37_sys.path.append(_d37_dir) if _d37_dir not in _d37_sys.path else None
from local_env import load_dotenv  # noqa: E402  (.env + Secret Manager, local only)

def run_integrity_check():
    """
    Verifies that the graph architecture complies with the Source Node design.
    Ensures no chunks are floating without a Source, and no Sources are floating without an Episode.
    """
    load_dotenv('podcast-gds.env', override=True)
    
    uri = os.environ.get('NEO4J_URI')
    user = os.environ.get('NEO4J_USERNAME')
    password = os.environ.get('NEO4J_PASSWORD')
    
    if not uri or not user or not password:
        print("ERROR: Neo4j credentials missing in environment.")
        sys.exit(1)
        
    driver = create_driver()
    
    q_isolated_chunks = "MATCH (c:Chunk) WHERE NOT (c)<-[:CONTAINS]-(:Source) RETURN count(c) as count"
    q_missing_source = "MATCH (s:Source) WHERE NOT (s)<-[:HAS_SOURCE]-(:Episode) RETURN count(s) as count"
    q_missing_tenant = "MATCH (s:Source) WHERE s.tenant_id IS NULL RETURN count(s) as count"
    
    failed = False
    
    try:
        with driver.session() as session:
            isolated_chunks = session.run(q_isolated_chunks).single()['count']
            missing_source = session.run(q_missing_source).single()['count']
            missing_tenant = session.run(q_missing_tenant).single()['count']
            
            print(f"Isolated Chunks (Missing Source Parent): {isolated_chunks}")
            if isolated_chunks > 0: failed = True
                
            print(f"Orphaned Sources (Missing Episode Parent): {missing_source}")
            if missing_source > 0: failed = True
                
            print(f"Sources Missing Tenant ID: {missing_tenant}")
            if missing_tenant > 0: failed = True
            
            if failed:
                print("\n❌ INTEGRITY CHECK FAILED. Orphaned nodes detected in schema.")
                sys.exit(1)
            else:
                print("\n✅ INTEGRITY CHECK PASSED. Graph complies with Source architecture.")
                
    except Exception as e:
        print(f"Error executing Neo4j validation queries: {e}")
        sys.exit(1)
    finally:
        driver.close()

if __name__ == "__main__":
    run_integrity_check()
