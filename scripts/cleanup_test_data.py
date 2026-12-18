import os
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), '../src/mcp_server'))
from neo4j_connection import create_driver  # noqa: E402 — the one driver factory (S2-79)
import os as _d37_os, sys as _d37_sys  # D-37: the shared env loader lives in src/mcp_server
_d37_dir = _d37_os.path.join(_d37_os.path.dirname(_d37_os.path.abspath(__file__)), '..', 'src', 'mcp_server')
_d37_sys.path.append(_d37_dir) if _d37_dir not in _d37_sys.path else None
from local_env import load_dotenv  # noqa: E402  (.env + Secret Manager, local only)

def cleanup_tests():
    load_dotenv('.env', override=True)
    driver = create_driver()
    
    # We delete everything associated with the test tenant, allowing the user to safely wipe the tests
    query = """
    MATCH (n)
    WHERE n.tenant_id = 'test_org_123'
    DETACH DELETE n
    RETURN count(n) as deleted_count
    """
    
    with driver.session() as session:
        result = session.run(query).single()
        print(f"Successfully deleted {result['deleted_count']} test nodes and their relationships from the database.")
        
    driver.close()

if __name__ == "__main__":
    cleanup_tests()
