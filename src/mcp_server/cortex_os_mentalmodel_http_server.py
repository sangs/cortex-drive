"""
HTTP server for cortex-os-mentalmodel tool
Exposes search_episodes_gds_by_question_tool via HTTP endpoint for Toolbox
"""

import json
import os
import asyncio
import time
import redis as redis_lib
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
from expert_tools import ExpertTools, TooManyNodeIds
from domain_registry import DOMAIN_COVERAGE_MAX_TERMS, LINK_READ_BUDGET_S, PERMIFY_ALLOWLIST_CACHE_TTL_S, NEO4J_WARMUP_MAX_S
from schema_guard import SHARE_LINK_SUBJECT_PREFIX
from link_read_budget import (LinkReadBudget, LinkReadBudgetExceeded, is_link_read_timeout, timeout_body,
                              require_valid_budget)
import tool_errors   # Neo4j paused / unreachable → 503 graph_unavailable on internal routes (decision D-7)
from local_env import load_dotenv  # D-37: .env + Secret Manager (local only)

load_dotenv()

# Log prefix for all permission cache operations (Redis hit/miss/error)
LOG_PERM_CACHE = "[PERM-CACHE/BENTO]"

# Sync Redis client — Bento uses BaseHTTPRequestHandler (no event loop)
_redis = redis_lib.Redis.from_url(
    os.environ.get("REDIS_URL", "redis://localhost:6379"),
    decode_responses=True,
    socket_connect_timeout=1,
    socket_timeout=1,
)
import authz_engine as _authz
_authz.init(_redis)   # shared ZedToken store (spicedb mode); no effect while AUTHZ_ENGINE_MODE=permify


def _cached_allowlist(user_id: str):
    """(hit, ids): the Redis copy of a user's Permify allowlist (key perm:{user_id}); a Redis error is a miss."""
    try:
        cached = _redis.get(f"perm:{user_id}")
        if cached is not None:
            return True, json.loads(cached)
    except Exception as e:
        print(f"{LOG_PERM_CACHE} Redis read failed: {e}")
    return False, None


def _cache_allowlist(user_id: str, allowed_ids: list) -> None:
    try:
        _redis.setex(f"perm:{user_id}", PERMIFY_ALLOWLIST_CACHE_TTL_S, json.dumps(allowed_ids))
    except Exception as e:
        print(f"{LOG_PERM_CACHE} Redis write failed: {e}")


def _resolve_allowed_ids_sync(user_id: str, tenant_id: str, budget: LinkReadBudget = None) -> list | None:
    """Resolve allowed node IDs for Bento (sync path).

    Returns None when Permify is unconfigured → legacy tenant_id-only mode.
    Redis hit avoids a Permify round-trip on every node-details request.
    A share link principal never reaches Permify (D-109, design 38.1): its security clause is tier-only
    (ExpertTools._base_security_clause) and its allowlist is never used, so the lookup is skipped, not just bounded.
    With a `budget` (guest link reads) the lookup on a cache miss runs under `asyncio.wait_for(remaining)`, because the OIDC
    token fetch and the DEPTH retry in the engine (authz_engine) sit outside its httpx timeout; the engine swallows errors and
    returns None, so a None with the budget spent is a timeout (504), not "Permify unconfigured".
    """
    if not user_id or str(user_id).startswith(SHARE_LINK_SUBJECT_PREFIX):
        return None
    hit, cached = _cached_allowlist(user_id)
    if hit:
        return cached
    from authz_engine import list_viewable_node_ids   # engine switch (spicedb-migration): Permify or SpiceDB behind one name
    if budget is not None:
        remaining = budget.check()

        async def _lookup():
            return await asyncio.wait_for(list_viewable_node_ids(user_id), timeout=remaining)
        allowed_ids = asyncio.run(_lookup())   # asyncio.TimeoutError (= TimeoutError) -> is_link_read_timeout -> 504
        if allowed_ids is None:
            budget.check()
            return None
        _cache_allowlist(user_id, allowed_ids)
        return allowed_ids
    # Cache miss — call Permify via asyncio.run (safe: Bento has no running event loop)
    try:
        allowed_ids = asyncio.run(list_viewable_node_ids(user_id))
        if allowed_ids is not None:
            _cache_allowlist(user_id, allowed_ids)
            print(f"{LOG_PERM_CACHE} miss — resolved {len(allowed_ids)} ids for user={user_id}, cached {PERMIFY_ALLOWLIST_CACHE_TTL_S}s")
        return allowed_ids
    except Exception as e:
        print(f"{LOG_PERM_CACHE} Permify fallback failed (non-fatal): {e}")
        return None


def _link_read_context(user_id: str, always: bool = False):
    """(driver, budget) for a guest link request, else (None, None) = shared pool, no budget. `always`: the route is a
    link route by definition (LINK_VIEW_ROUTES); otherwise only a `share_link:` principal is (design §38.1)."""
    if not (always or str(user_id or "").startswith(SHARE_LINK_SUBJECT_PREFIX)):
        return None, None
    from neo4j_connection import get_link_read_driver
    return get_link_read_driver(), LinkReadBudget()


# Share-link view routes (guest-access design 2026-12-01 §4).
LINK_VIEW_ROUTES = ("/profile_graph", "/graph_neighbourhood", "/group_members", "/node_adjacent")

class ToolHandler(BaseHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        super().end_headers()

    def _send_json(self, status: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def _graph_failure(self, e: Exception, budgeted: bool = False) -> bool:
        """Answer a Neo4j failure the callers tell apart from a real error. A budgeted (guest link) request that ran out of
        time or hit the pool / transaction timeout is 504 `link_read_timeout` (checked first: Bento did not confirm a pause);
        a driver outage is 503 `graph_unavailable` (D-7). True when answered."""
        if budgeted and is_link_read_timeout(e):
            print(f"[LINK-READ] {self.path} -> 504 link_read_timeout ({type(e).__name__})")
            self._send_json(504, timeout_body())
            return True
        if tool_errors.is_graph_outage(e):
            if budgeted:
                print(f"[LINK-READ] {self.path} -> 503 graph_unavailable ({type(e).__name__})")
            self._send_json(503, tool_errors.tool_error(e))
            return True
        return False

    def do_OPTIONS(self):
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        """Handle POST requests to tools"""
        if self.path == "/search_episodes_gds_by_question_tool":
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(content_length).decode("utf-8")
                params = json.loads(body)
                question = params.get("question")
                k = params.get("k", 5)
                limit = params.get("limit", 10)
                
                if not question:
                    self.send_error(400, "Missing required parameter: question")
                    return
                
                tenant_id = os.environ.get("TENANT_ID", "org_3AacpFBbt39hPmDKyZyNBQuuM6t")
                expert = ExpertTools(tenant_id=tenant_id)
                try:
                    result = expert.search_episodes_gds_by_question(question, k=k, limit=limit)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"result": result}).encode("utf-8"))
                finally:
                    expert.close()
            except Exception as e:
                self.send_error(500, f"Internal server error: {str(e)}")

        elif self.path == "/get_node_details":
            budget = None
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(content_length).decode("utf-8")
                params = json.loads(body)
                # Handle both node_id and element_id for cross-compatibility
                node_id = params.get("node_id") or params.get("element_id")
                node_name = params.get("node_name")
                
                tenant_id = self.headers.get("x-tenant-id") or os.environ.get("TENANT_ID", "org_3AacpFBbt39hPmDKyZyNBQuuM6t")
                user_id = self.headers.get("x-user-id") or ""
                guest_share_anchor = self.headers.get("x-guest-share-anchor") or ""
                link_driver, budget = _link_read_context(user_id)   # a link principal: bounded driver + budget (design §38.1)
                allowed_ids = (_resolve_allowed_ids_sync(user_id, tenant_id, budget))

                expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id,
                                     guest_share_anchor=guest_share_anchor, allowed_ids=allowed_ids,
                                     driver=link_driver, budget=budget)
                try:
                    result_str = expert.get_node_details(node_id=node_id, node_name=node_name,
                                                         visible_node_ids=params.get("visible_node_ids"))
                    result = json.loads(result_str)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps(result).encode("utf-8"))
                finally:
                    expert.close()
            except Exception as e:
                if budget is not None and self._graph_failure(e, budgeted=True):   # link request only: other callers unchanged
                    return
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path == "/nodes_in_tenant":
            # Gateway owner share checks (S2-43): which of these node ids belong to the caller's tenant.
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                params = json.loads(self.rfile.read(content_length).decode("utf-8") or "{}")
                tenant_id = self.headers.get("x-tenant-id") or ""
                if not tenant_id:
                    self.send_error(400, "x-tenant-id required")
                    return
                expert = ExpertTools(tenant_id=tenant_id)
                try:
                    classified = expert.nodes_in_tenant(params.get("node_ids") or [], owner_id=params.get("owner_id") or "")
                finally:
                    expert.close()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"node_ids": classified["own"], "everyone_ids": classified["everyone"]}).encode("utf-8"))
            except TooManyNodeIds as e:   # D-42 B3: explicit refusal with the count, never a silent truncation
                self.send_response(413)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(e), "count": e.count, "limit": e.limit}).encode("utf-8"))
            except Exception as e:
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path == "/share_roots":
            # Unified shares phase 1 (2026-10-29): which selected nodes become share roots. Internal call.
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                params = json.loads(self.rfile.read(content_length).decode("utf-8") or "{}")
                tenant_id = self.headers.get("x-tenant-id") or ""
                if not tenant_id:
                    self.send_error(400, "x-tenant-id required")
                    return
                expert = ExpertTools(tenant_id=tenant_id)
                try:
                    result = expert.share_roots(params.get("node_ids") or [], owner_id=params.get("owner_id") or "")
                finally:
                    expert.close()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode("utf-8"))
            except TooManyNodeIds as e:   # D-42 B3: explicit refusal with the count, never a silent truncation
                self.send_response(413)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(e), "count": e.count, "limit": e.limit}).encode("utf-8"))
            except Exception as e:
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path in ("/transfer_items", "/transfer_keep", "/transfer_delete"):
            # Steward review (S2-50 §3b): internal calls from the gateway's utils/transfers.js only (Bento is
            # IAM-locked). The gateway checks the requester is the transfer's steward before calling.
            try:
                from neo4j_connection import get_driver
                import ownership
                content_length = int(self.headers.get("Content-Length", 0))
                params = json.loads(self.rfile.read(content_length).decode("utf-8") or "{}")
                args = (get_driver(), params.get("steward") or "", params.get("transfer_id") or "", params.get("tenant_id") or "")
                if self.path == "/transfer_items":
                    result = ownership.transfer_items(*args)
                elif self.path == "/transfer_keep":
                    result = {"changed": ownership.keep_transferred(*args, params.get("source_ids"))}
                else:
                    result = ownership.delete_transferred_sources(*args, params.get("source_ids") or [])
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode("utf-8"))
            except ValueError as e:
                self.send_error(400, str(e))
            except Exception as e:
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path in ("/owner_ids", "/owned_nodes", "/transfer_owner", "/node_tenants"):
            # Offboarding (S2-50): internal calls from the gateway's utils/offboarding.js only (Bento is IAM-locked).
            # No end-user identity: these read or move ownership by person, across organizations.
            try:
                from neo4j_connection import get_driver
                import ownership
                content_length = int(self.headers.get("Content-Length", 0))
                params = json.loads(self.rfile.read(content_length).decode("utf-8") or "{}")
                driver = get_driver()
                if self.path == "/owner_ids":
                    result = {"owner_ids": ownership.owner_ids(driver)}
                elif self.path == "/node_tenants":
                    result = {"tenants": ownership.node_tenants(driver, params.get("node_ids") or [])}
                elif self.path == "/owned_nodes":
                    result = {"nodes": ownership.owned_nodes(driver, params.get("owner_id") or "",
                                                             params.get("extra_node_ids") or [])}
                else:
                    result = {"changed": ownership.transfer_owner(driver, params.get("from_sub") or "",
                                                                  params.get("transfers") or [])}
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode("utf-8"))
            except ValueError as e:
                self.send_error(400, str(e))
            except Exception as e:
                if tool_errors.is_graph_outage(e):
                    # Expected while the owner has Neo4j paused (D-7): a typed answer the caller can tell apart
                    # from a real failure (the sweep skips instead of failing the daily job).
                    body = json.dumps(tool_errors.tool_error(e)).encode("utf-8")
                    self.send_response(503)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path in ("/nodes_by_ids", "/shared_view"):
            # Live shared graph view (unified shares phase 1): the given nodes the requester may see now.
            # Requires a requester: an empty x-user-id would be an internal (whole-tenant) call.
            budget = None
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                params = json.loads(self.rfile.read(content_length).decode("utf-8") or "{}")
                tenant_id = self.headers.get("x-tenant-id") or ""
                user_id = self.headers.get("x-user-id") or ""
                if not tenant_id or not user_id:
                    self.send_error(400, "x-tenant-id and x-user-id required")
                    return
                link_driver, budget = _link_read_context(user_id)   # a link principal: bounded driver + budget (design §38.1)
                allowed_ids = (_resolve_allowed_ids_sync(user_id, tenant_id, budget))
                expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids,
                                     driver=link_driver, budget=budget)
                try:
                    if self.path == "/shared_view":   # "Shared with me" Open: the grant's live reach (design 2026-12-11)
                        result = expert.shared_view(params.get("root_ids") or [])
                    else:
                        result = expert.nodes_by_ids(params.get("node_ids") or [])
                finally:
                    expert.close()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode("utf-8"))
            except TooManyNodeIds as e:   # B2: explicit refusal with the count, never a silent truncation
                self.send_response(413)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(e), "count": e.count, "limit": e.limit}).encode("utf-8"))
            except Exception as e:
                if self._graph_failure(e, budgeted=budget is not None):
                    return
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path in LINK_VIEW_ROUTES:
            # Share-link views (guest-access design 2026-12-01 §4): profile preset, double-click expand, grouper
            # members. Read-only; always as an explicit requester (a link principal for guests), never internal.
            budget = None
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                params = json.loads(self.rfile.read(content_length).decode("utf-8") or "{}")
                tenant_id = self.headers.get("x-tenant-id") or ""
                user_id = self.headers.get("x-user-id") or ""
                if not tenant_id or not user_id:
                    self.send_error(400, "x-tenant-id and x-user-id required")
                    return
                link_driver, budget = _link_read_context(user_id, always=True)   # link routes: bounded driver + budget (design §38.1)
                allowed_ids = _resolve_allowed_ids_sync(user_id, tenant_id, budget)
                expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids,
                                     driver=link_driver, budget=budget)
                try:
                    if self.path == "/profile_graph":
                        result = expert.profile_graph(params.get("node_id") or "", params.get("max_nodes") or 0)
                    elif self.path == "/graph_neighbourhood":
                        result = expert.graph_neighbourhood(params.get("node_id") or "", params.get("max_nodes") or 0)
                    elif self.path == "/node_adjacent":
                        result = expert.node_adjacent(params.get("node_id") or "", params.get("candidate_ids") or [])
                    else:
                        result = {"members": expert.group_members(params.get("node_id") or "", params.get("max_members") or 0)}
                finally:
                    expert.close()
                body = json.dumps(result).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
            except Exception as e:
                if self._graph_failure(e, budgeted=budget is not None):
                    return
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path == "/overview":
            # §4.5 open discovery: what the asker can see (same identity handling and requester rule as /domain_coverage).
            try:
                tenant_id = self.headers.get("x-tenant-id") or ""
                user_id = self.headers.get("x-user-id") or ""
                guest_share_anchor = self.headers.get("x-guest-share-anchor") or ""
                if not tenant_id or not user_id:
                    self.send_error(400, "x-tenant-id and x-user-id required")
                    return
                allowed_ids = _resolve_allowed_ids_sync(user_id, tenant_id)
                expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id,
                                     guest_share_anchor=guest_share_anchor, allowed_ids=allowed_ids)
                expert.exclude_in_review_transfers = True   # a chat answer (S2-50 §3b)
                try:
                    result = expert.overview()
                finally:
                    expert.close()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result, default=str).encode("utf-8"))
            except Exception as e:
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path == "/domain_coverage":
            # Routing v2 coverage check (cross-domain design 2026-11-09 §4.1 rule 3): per content domain, does the
            # asker see anything on these terms? Same identity handling as /get_node_details; a requester is
            # required (an empty x-user-id would be an internal whole-tenant call).
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                params = json.loads(self.rfile.read(content_length).decode("utf-8") or "{}")
                tenant_id = self.headers.get("x-tenant-id") or ""
                user_id = self.headers.get("x-user-id") or ""
                guest_share_anchor = self.headers.get("x-guest-share-anchor") or ""
                if not tenant_id or not user_id:
                    self.send_error(400, "x-tenant-id and x-user-id required")
                    return
                terms = [str(t) for t in (params.get("terms") or [])][:DOMAIN_COVERAGE_MAX_TERMS]
                allowed_ids = _resolve_allowed_ids_sync(user_id, tenant_id)
                expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id,
                                     guest_share_anchor=guest_share_anchor, allowed_ids=allowed_ids)
                expert.exclude_in_review_transfers = True   # routes a chat question (S2-50 §3b)
                try:
                    coverage = expert.domain_coverage(terms)
                finally:
                    expert.close()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"coverage": coverage}).encode("utf-8"))
            except Exception as e:
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path == "/entity_catalog":
            # Gateway routing catalog for the caller's tenant (S2-60): refetched when entcat_version changes.
            try:
                tenant_id = self.headers.get("x-tenant-id") or ""
                if not tenant_id:
                    self.send_error(400, "x-tenant-id required")
                    return
                from entity_catalog import build_entity_catalog
                expert = ExpertTools(tenant_id=tenant_id)
                try:
                    catalog = build_entity_catalog(expert.driver, tenant_id)
                finally:
                    expert.close()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(catalog).encode("utf-8"))
            except Exception as e:
                self.send_error(500, f"Internal server error: {str(e)}")
        elif self.path == "/get_composition_subtree":
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(content_length).decode("utf-8")
                params = json.loads(body)
                root_node_id = params.get("root_node_id")
                max_depth    = int(params.get("max_depth", 5))
                if not root_node_id:
                    self.send_error(400, "root_node_id required")
                    return

                tenant_id = self.headers.get("x-tenant-id") or os.environ.get("TENANT_ID", "org_3AacpFBbt39hPmDKyZyNBQuuM6t")
                expert = ExpertTools(tenant_id=tenant_id)
                try:
                    result = expert.get_composition_subtree(root_node_id, max_depth)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps(result).encode("utf-8"))
                finally:
                    expert.close()
            except Exception as e:
                self.send_error(500, f"Internal server error: {str(e)}")

        else:
            self.send_error(404, "Not Found")
    def do_GET(self):
        """Handle GET requests (for health check)"""
        if self.path == "/health":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            # The gateway reads the budget (boot order check, design §38.1) and the graph instance (marker key, §38.2).
            from neo4j_connection import graph_instance
            self.wfile.write(json.dumps({"status": "ok", "link_read_budget_s": LINK_READ_BUDGET_S,
                                         "graph_instance": graph_instance()}).encode("utf-8"))
        else:
            self.send_error(404, "Not Found")
    
    def log_message(self, format, *args):
        """Suppress default logging"""
        pass


def main():
    # Ensure required environment variables are present
    missing = [
        name
        for name in ("NEO4J_URI", "NEO4J_USERNAME", "NEO4J_PASSWORD", "OPENAI_API_KEY")
        if not os.environ.get(name)
    ]
    if missing:
        raise RuntimeError(
            f"Missing required environment variables: {', '.join(missing)}"
        )
    
    # Default port, can be overridden by PORT environment variable
    port = int(os.environ.get("PORT", "8000"))
    server_address = ("", port)
    # Warm the shared Neo4j pool before the port opens (cold-start fix, 2026-11-12), and serve requests concurrently:
    # a single-threaded HTTPServer made a coverage check, a catalog fetch and node details from different users queue.
    from neo4j_connection import warm as warm_neo4j, warm_link_read_driver
    require_valid_budget()   # the link-read caps must fit the budget (design §38.1 g): fail loudly at boot
    warm_started = time.monotonic()
    shared_ready = warm_neo4j()
    print(f"[WARMUP] Neo4j pool {'ready' if shared_ready else 'NOT ready'}")
    if shared_ready:   # the link-read pool opens inside what is left of the SAME warm budget, so the port never opens later
        left = NEO4J_WARMUP_MAX_S - (time.monotonic() - warm_started)
        print(f"[WARMUP] Neo4j link-read pool {'ready' if warm_link_read_driver(left) else 'NOT ready'}")
    ThreadingHTTPServer.daemon_threads = True
    httpd = ThreadingHTTPServer(server_address, ToolHandler)
    
    print(f"Starting cortex-os-mentalmodel HTTP server on port {port}...")
    print(f"Endpoint: http://localhost:{port}/search_episodes_gds_by_question_tool")
    httpd.serve_forever()


if __name__ == "__main__":
    main()

