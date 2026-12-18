#!/usr/bin/env python3
"""Shared Neo4j connection helper for scripts/neo4j_diagnostics/.

Uses the same environment variables as src/mcp_server/expert_tools.py
(NEO4J_URI, NEO4J_USERNAME, NEO4J_PASSWORD) so these scripts talk to the same
database as the running application.
"""
import os
from contextlib import contextmanager

import os as _d37_os, sys as _d37_sys  # D-37: the shared env loader lives in src/mcp_server
_d37_dir = _d37_os.path.join(_d37_os.path.dirname(_d37_os.path.abspath(__file__)), '..', '..', 'src', 'mcp_server')
_d37_sys.path.append(_d37_dir) if _d37_dir not in _d37_sys.path else None
from local_env import load_dotenv  # noqa: E402  (.env + Secret Manager, local only)
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), '../../src/mcp_server'))
from neo4j_connection import create_driver  # noqa: E402 — the one driver factory (S2-79)

load_dotenv()


def get_driver():
    return create_driver()


@contextmanager
def neo4j_session():
    """Yields a Neo4j session; closes the driver on exit."""
    driver = get_driver()
    try:
        with driver.session() as session:
            yield session
    finally:
        driver.close()
