import os
from local_env import load_dotenv  # D-37: .env + Secret Manager (local only)

# Load environment variables from .env file
load_dotenv()

import uvicorn
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse
import contextvars
import asyncio
import json
from tool_errors import tool_error_json   # Neo4j outage → error_code graph_unavailable (S2-90)
import redis.asyncio as aioredis
from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import Field
from typing import List, Optional

# Local dependency
from expert_tools import ExpertTools
# The chat server: content transferred to a steward stays out of their answers until "Keep as mine" (S2-50 §3b).
ExpertTools.exclude_in_review_transfers = True
from domain_registry import BRIDGE_DEFAULT_LIMIT, BRIDGE_MAX_LIMIT, MCP_HTTP_PATH, MCP_TOOL_THREADS
from entity_catalog import version_key as entity_catalog_version_key

# Contextvar to hold the tenant_id extracted from the request headers
tenant_id_var: contextvars.ContextVar[str] = contextvars.ContextVar("tenant_id", default="")
# Contextvar to hold the authenticated Clerk user ID (sub claim)
user_id_var: contextvars.ContextVar[str] = contextvars.ContextVar("user_id", default="")
# Contextvar to hold the 'Schema Readable' permission state
schema_readable_var: contextvars.ContextVar[bool] = contextvars.ContextVar("schema_readable", default=False)
# Contextvar to hold the gateway-assigned user type (x-user-type; schema_guard USER_TYPE_*)
user_type_var: contextvars.ContextVar[str] = contextvars.ContextVar("user_type", default="")
# Contextvar to hold the authorized node ID for Guest Share Tokens
guest_share_anchor_var: contextvars.ContextVar[str] = contextvars.ContextVar("guest_share_anchor", default="")
# Log prefix for all permission cache operations (Redis hit/miss/error)
LOG_PERM_CACHE = "[PERM-CACHE/MCP]"

# Contextvar to hold resolved allowed node IDs (list | None; None = legacy tenant_id mode)
allowed_ids_var: contextvars.ContextVar[list | None] = contextvars.ContextVar("allowed_ids", default=None)
# Contextvar to hold perm_version at request start for staleness detection
perm_version_var: contextvars.ContextVar[str] = contextvars.ContextVar("perm_version", default="0")

# Async Redis client — shared across all requests (connection pool managed by aioredis)
_redis = aioredis.Redis.from_url(
    os.environ.get("REDIS_URL", "redis://localhost:6379"),
    decode_responses=True,
    socket_connect_timeout=1,
    socket_timeout=1,
)
import authz_engine as _authz
_authz.init(_redis)   # shared ZedToken store (spicedb mode); no effect while AUTHZ_ENGINE_MODE=permify


async def _resolve_allowed_ids(user_id: str, tenant_id: str) -> tuple[list | None, str]:
    """Resolve allowed node IDs from Redis cache, falling back to Permify on miss.

    Returns (allowed_ids, perm_version).
    allowed_ids=None means Permify is unconfigured → legacy tenant_id-only mode.
    """
    if not user_id:
        return None, "0"
    perm_key = f"perm:{user_id}"
    version_key = f"perm_version:{tenant_id}"
    try:
        cached, version = await _redis.mget(perm_key, version_key)
        if cached is not None:
            print(f"{LOG_PERM_CACHE} hit user={user_id} version={version or '0'}")
            return json.loads(cached), version or "0"
    except Exception as e:
        print(f"{LOG_PERM_CACHE} Redis read failed, falling back to Permify: {e}")
    # Cache miss — resolve from Permify (LookupEntity traverses live parent tuples at depth 5)
    from authz_engine import list_viewable_node_ids
    allowed_ids = await list_viewable_node_ids(user_id)
    version = "0"
    try:
        version = await _redis.get(version_key) or "0"
        if allowed_ids is not None:
            await _redis.setex(perm_key, 300, json.dumps(allowed_ids))
            print(f"{LOG_PERM_CACHE} miss — resolved {len(allowed_ids)} ids for user={user_id}, cached 300s")
    except Exception as e:
        print(f"{LOG_PERM_CACHE} Redis write failed (non-fatal): {e}")
    return allowed_ids, version


async def _get_current_allowed_ids() -> list | None:
    """Return allowed_ids from context, re-resolving from Permify if perm_version changed.

    Called at the start of every MCP tool to detect mid-session permission revocations.
    The Redis GET adds ~0.5ms — negligible against a Cypher query.
    """
    user_id = user_id_var.get() or ""
    tenant_id = tenant_id_var.get() or ""
    if not user_id:
        return None
    try:
        current_version = await _redis.get(f"perm_version:{tenant_id}") or "0"
        if current_version != perm_version_var.get():
            print(f"{LOG_PERM_CACHE} version stale (stored={perm_version_var.get()} current={current_version}) — re-resolving")
            allowed_ids, new_version = await _resolve_allowed_ids(user_id, tenant_id)
            allowed_ids_var.set(allowed_ids)
            perm_version_var.set(new_version)
            return allowed_ids
    except Exception:
        pass
    return allowed_ids_var.get()

mcp = FastMCP(
    "cortex-os-mentalmodel",
    transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    # Stateless HTTP: no session lives in an instance's memory, so any instance can answer any call.
    streamable_http_path=MCP_HTTP_PATH,
    stateless_http=True,
    json_response=True,
)

@mcp.tool()
async def search_episodes_gds_by_question_tool(
    question: str = Field(description="The natural language question or topic to search for."),
    k: Optional[int] = Field(5, description="Number of vector neighbors to find. Default 5."),
    limit: Optional[int] = Field(10, description="Total number of final results to return. Default 10.")
) -> str:
    """Extended search combining vector index with GDS KNN. Wraps ExpertTools.search_episodes_gds_by_question."""
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.search_episodes_gds_by_question, question, k=k, limit=limit)
    except Exception as e:
        print(f"Error in search_episodes_gds_by_question_tool: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def search_episodes_by_question_tool(
    question: str = Field(description="The natural language question or topic to search for."),
    k: Optional[int] = Field(5, description="Number of vector neighbors to find. Default 5.")
) -> str:
    """Search for relevant episodes using vector similarity search on chunk embeddings.
    Returns JSON string with EpisodeTitle, EpisodeNumber, ChunkContent, and SimilarityScore.
    Use this for summarization or detailed content questions.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.search_episodes_by_question, question, k=k)
    except Exception as e:
        print(f"Error in search_episodes_by_question_tool: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def search_document_blocks(
    question: str = Field(description="The question to answer from document passages (PDF/DOCX/PPTX sources)."),
    top_k: Optional[int] = Field(8, description="Maximum passages to return (capped at 8)."),
) -> str:
    """Phase B M5: hybrid (vector + keyword) search over document passages. Read-only.

    Returns JSON {"blocks": [...], "cited_sources": [...]}: each block has its text, page, section and a
    `citation` with a server-built `cite_url`. Cite every document fact with it. Blocks with
    derived_by = "vlm" are AI-generated figure descriptions. Disabled unless ENABLE_DOCUMENT_DOMAIN is on.
    """
    from domain_registry import ENABLE_DOCUMENT_DOMAIN
    if not ENABLE_DOCUMENT_DOMAIN:
        return json.dumps({"error": "document search is not enabled"})
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    print(f"[AUTHZ/MCP] search_document_blocks: mode={'permify' if allowed_ids is not None else 'legacy'} ids={len(allowed_ids) if allowed_ids is not None else 'N/A'}")
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return json.dumps(await asyncio.to_thread(expert.search_document_blocks, question, top_k=top_k), default=str)
    except Exception as e:
        print(f"Error in search_document_blocks: {e}")
        return tool_error_json(e)
    finally:
        expert.close()


@mcp.tool()
async def query_relevant_chunks_hybrid_tool(
    question: str = Field(description="The natural language question or topic to search for using Hybrid (Vector + BM25) search."),
    top_k: Optional[int] = Field(10, description="Number of results to return. Default 10.")
) -> str:
    """
    Perform a High-Fidelity Hybrid Search (BM25 + Vector) with Reciprocal Rank Fusion (RRF).
    This is the most accurate tool for finding specific context from transcripts.
    It combines conceptual depth (Vector) with literal keyword precision (BM25).
    
    Returns JSON with episode metadata and transcript chunks.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    print(f"[AUTHZ/MCP] query_relevant_chunks_hybrid_tool: mode={'permify' if allowed_ids is not None else 'legacy'} ids={len(allowed_ids) if allowed_ids is not None else 'N/A'}")
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return json.dumps(await asyncio.to_thread(expert.query_relevant_chunks_hybrid, question, top_k=top_k))
    except Exception as e:
        print(f"Error in query_relevant_chunks_hybrid_tool: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def get_context() -> str:
    """Gets the context for how to use & access podcast episode data. Always run this first and store in your memory."""
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.get_tool_context)
    except Exception as e:
        print(f"Error in get_context: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def get_tool_statistics() -> str:
    """
    Get statistics about episodes in the database.
    Returns counts of episodes, topics, reference links, and transcript chunks.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.get_episode_statistics)
    except Exception as e:
        print(f"Error in get_tool_statistics: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def find_episodes_by_people(question: str) -> str:
    """
    Search for episodes that feature specific people (hosts, guests, or listeners).
    Searches for people whose names contain the given question string
    and returns all episodes where they appear, along with their relationship type
    to the episode (e.g., HOSTS, GUEST_ON, LISTENS_TO_EPISODE, etc.).
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.find_episodes_by_people, question)
    except Exception as e:
        print(f"Error in find_episodes_by_people: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def get_episodes_with_cast() -> str:
    """
    List all available podcast episodes along with their hosts and guests.
    Use this for broad discovery of the podcast catalog.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.get_episodes_with_cast)
    except Exception as e:
        print(f"Error in get_episodes_with_cast: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def find_episodes_by_concept(question: str) -> str:
    """
    Search for episodes that discuss specific concepts or ideas.
    Performs a case-insensitive search on both concept names and descriptions
    to find relevant episodes.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.find_episodes_by_concept, question)
    except Exception as e:
        print(f"Error in find_episodes_by_concept: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def find_episodes_by_topic(question: str) -> str:
    """
    Search for episodes that contain specific topics or keywords.
    Performs a case-insensitive search across episode names, descriptions,
    and topic names to find episodes that match the given question.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.find_episodes_by_topic, question)
    except Exception as e:
        print(f"Error in find_episodes_by_topic: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def find_episodes_by_technology(question: str) -> str:
    """
    Search for episodes that discuss specific technologies or tools.
    Performs a case-insensitive search on technology names to find relevant episodes
    that discuss or mention the technology.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.find_episodes_by_technology, question)
    except Exception as e:
        print(f"Error in find_episodes_by_technology: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def find_episodes_by_reference(reference_string: str) -> str:
    """
    Find episodes that have reference links containing the input string.
    Searches for episodes that are connected to reference links
    through the HAS_REFERENCE relationship, where the reference URL or text
    contains the provided string. It performs a case-insensitive search.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.find_episodes_by_reference, reference_string)
    except Exception as e:
        print(f"Error in find_episodes_by_reference: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def find_episodes_by_mentions(search_terms: str) -> str:
    """
    Find episodes that mention the input search term in their reference links.
    Performs a case-insensitive search on reference URLs and text to find relevant episodes.
    Returns episodes with the matched reference link and which search term was matched.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.find_episodes_by_mentions, search_terms)
    except Exception as e:
        print(f"Error in find_episodes_by_mentions: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def get_people_by_episode_tool(
    episode_name: str = Field(description="The name or partial name of the episode to find people for.")
) -> str:
    """Find all people (hosts, guests, etc.) associated with a specific episode.
    Returns JSON string with person_name, relationship, episode_title, and episode_number.
    Use this when you have an episode and need to know who the guest or host is.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.get_people_by_episode, episode_name)
    except Exception as e:
        print(f"Error in get_people_by_episode: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def run_cypher_query(
    query: str = Field(description="A read-only Cypher query. Filter with $tenant_id.")
) -> str:
    """
    Owner-only, READ-ONLY raw Cypher (S2-20, AP-26): non-owners are refused, write/admin keywords
    are refused, the query runs in a READ-access transaction (the database rejects writes), and
    other tenants' nodes are withheld from the result. Not offered to the chat LLM or to guests.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    schema_readable = schema_readable_var.get()
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.run_cypher_query, query, requesting_user_id=user_id, schema_readable=schema_readable)
    finally:
        expert.close()

@mcp.tool()
async def get_node_details(
    node_id: Optional[str] = Field(None, description="The unique element_id of the node."),
    node_name: Optional[str] = Field(None, description="The 'name' property of the node (fallback).")
) -> str:
    """
    Fetch all properties and labels for a specific node by its 'element_id' or 'name'.
    Use this to 'enrich' your knowledge of an entity once you have its handle from a search.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.get_node_details, node_id=node_id, node_name=node_name)
    except Exception as e:
        print(f"Error in get_node_details: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def view_source_live(
    url: str = Field(description="The website URL to re-fetch live content for. Must already be a registered WebsiteSource for this tenant.")
) -> str:
    """
    On-demand live re-fetch of a website source's current content and captured diagram
    image URLs — shows what's on the page right now, not the ingestion-time snapshot.
    Only works for URLs already registered as a WebsiteSource; any other URL returns an
    error rather than being fetched.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.view_source_live, url=url)
    except Exception as e:
        print(f"Error in view_source_live: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

def _visibility_error(visibility: str) -> str | None:
    """S2-44 / M5-11: validate the visibility chosen when adding a source (same rule as the gateway's
    source_visibility.js): private for every source writer, organization for the owner or an
    organization admin, public for the platform owner only. Empty user id = internal call."""
    from schema_guard import (SOURCE_VISIBILITIES, SOURCE_VISIBILITY_PRIVATE, SOURCE_VISIBILITY_ORGANIZATION,
                              ORGANIZATION_VISIBILITY_USER_TYPES)
    if visibility not in SOURCE_VISIBILITIES:
        return json.dumps({"error": f"visibility must be one of {SOURCE_VISIBILITIES}"})
    requester = user_id_var.get() or ""
    if not requester or requester == os.environ.get("OWNER_USER_ID", "") or visibility == SOURCE_VISIBILITY_PRIVATE:
        return None
    if visibility == SOURCE_VISIBILITY_ORGANIZATION:
        if user_type_var.get() in ORGANIZATION_VISIBILITY_USER_TYPES:
            return None
        return json.dumps({"error": "Only the owner or an organization admin can choose 'organization' visibility."})
    return json.dumps({"error": f"Only the owner can choose '{visibility}' visibility."})


def _source_writer_error() -> str | None:
    """Who may add sources (2026-10-28, roles doc §3): the owner and organization admins/members; never
    collaborators, guests or the trial key. Enforced here as well as in the gateway (requireSourceWriter),
    because the gateway's /api catch-all proxies the MCP protocol itself, so a signed-in user could call
    these tools directly. An empty user id means an internal call."""
    from schema_guard import SOURCE_WRITER_USER_TYPES
    requester = user_id_var.get() or ""
    if not requester or requester == os.environ.get("OWNER_USER_ID", ""):
        return None
    if user_type_var.get() in SOURCE_WRITER_USER_TYPES:
        return None
    print(f"[AUTHZ/MCP] refused source registration by user={requester[:12]} type={user_type_var.get() or 'none'}")
    return json.dumps({"error": "Only members of an organization can add sources."})


def _foreign_source_error(label: str, key_prop: str, key_value: str, graph_tenant: str, requester: str) -> str | None:
    """A source with this address already exists in the tenant and someone else added it: refuse without
    saying more (no existence leak, and never a new revision of another person's source). Sources from
    before 2026-10-28 have no owner_id; they belong to the platform owner."""
    if not requester or requester == os.environ.get("OWNER_USER_ID", ""):
        return None
    from schema_guard import SOURCE_CONNECTOR_LABELS
    if label not in SOURCE_CONNECTOR_LABELS:
        raise ValueError(f"not a source label: {label}")
    from neo4j_connection import get_driver
    rec = get_driver().execute_query(
        f"MATCH (s:{label} {{tenant_id: $tenant_id}}) WHERE s[$key_prop] = $key_value RETURN s.owner_id AS owner_id LIMIT 1",
        tenant_id=graph_tenant, key_prop=key_prop, key_value=key_value).records
    if rec and rec[0]["owner_id"] != requester:
        print(f"[AUTHZ/MCP] refused re-adding a source added by someone else (user={requester[:12]})")
        return json.dumps({"error": "This source can't be added."})
    return None


@mcp.tool()
async def register_website_source(
    url: str = Field(description="The website URL to fetch, extract, and register as a new queryable WebsiteSource."),
    visibility: Optional[str] = Field("private", description="Who will see it: private (default) | organization | public (owner only)."),
) -> str:
    """
    Fetches a website URL, extracts its content via LLM, and registers it as a
    WebsiteSource node in the graph — the user-facing counterpart to the standalone
    scripts/ingest_web.py script. Not exposed to the LLM's chat tool-calling loop
    (omitted from the gateway's mcpToolsDefinitions) — only reachable via a dedicated UI
    action, since letting the LLM decide to fetch-and-ingest arbitrary URLs from chat text
    would be a real cost/safety problem. Runs the actual fetch/extraction/write off the
    event loop (asyncio.to_thread) since it's slow — network fetch + LLM extraction +
    several Neo4j writes — mirroring the existing _check_neo4j_connectivity precedent for
    exactly this class of problem, so one slow ingestion doesn't stall concurrent requests
    on this server.
    """
    from ingestion.adapters.web_url import WebUrlAdapter, validate_public_url
    from ingestion_engine import IngestionEngine

    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    owner_error = _source_writer_error()
    if owner_error:
        return owner_error
    from schema_guard import SOURCE_VISIBILITY_DEFAULT, SOURCE_VISIBILITY_PUBLIC, PUBLIC_TENANT_ID
    visibility = (visibility or SOURCE_VISIBILITY_DEFAULT).strip().lower()
    visibility_error = _visibility_error(visibility)
    if visibility_error:
        return visibility_error
    graph_tenant = PUBLIC_TENANT_ID if visibility == SOURCE_VISIBILITY_PUBLIC else tenant_id
    user_id = user_id_var.get() or os.environ.get("OWNER_USER_ID") or ""
    if not user_id:
        return json.dumps({"error": "No owner_id available for this request."})

    try:
        validate_public_url(url)
    except ValueError as e:
        return tool_error_json(e)

    neo4j_uri = os.environ.get("NEO4J_URI")
    neo4j_user = os.environ.get("NEO4J_USERNAME")
    neo4j_password = os.environ.get("NEO4J_PASSWORD")
    if not neo4j_uri or not neo4j_user or not neo4j_password:
        return json.dumps({"error": "Server misconfiguration: missing Neo4j credentials."})
    foreign_error = await asyncio.to_thread(_foreign_source_error, "WebsiteSource", "base_url", url, graph_tenant, user_id_var.get() or "")
    if foreign_error:
        return foreign_error

    def _ingest() -> dict:
        adapter = WebUrlAdapter(url, graph_tenant, user_id)
        unprocessed = adapter.get_unprocessed_items()
        if not unprocessed:
            return {"skipped": True, "message": "Content unchanged since last ingestion — already registered."}
        engine = IngestionEngine(tenant_id=graph_tenant, visibility=visibility)
        try:
            node_id = adapter.process_item(url, engine)
        finally:
            engine.close()
        return {"node_id": node_id}

    try:
        result = await asyncio.to_thread(_ingest)
    except Exception as e:
        print(f"Error in register_website_source: {e}")
        return tool_error_json(e)

    if result.get("node_id"):
        # S2-60: the new title routes from the next question (gateway refetches this tenant's catalog).
        try:
            await _redis.incr(entity_catalog_version_key(graph_tenant))
        except Exception as e:  # noqa: BLE001 — a missed bump only delays routing by this title
            print(f"[CATALOG] version bump failed for {graph_tenant}: {type(e).__name__}: {e}")
        allowed_ids = await _get_current_allowed_ids()
        expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
        try:
            details = json.loads(expert.get_node_details(node_id=result["node_id"]))
            if details and not details[0].get("error"):
                result["name"] = details[0].get("properties", {}).get("name")
                result["description"] = details[0].get("properties", {}).get("description")
        except Exception as e:
            print(f"register_website_source: node_id enrichment lookup failed (non-fatal): {e}")
        finally:
            expert.close()

    result["visibility"] = visibility
    return json.dumps(result)

@mcp.tool()
async def register_document_source(
    url: str = Field(description="Public URL of a PDF, DOCX or PPTX document to ingest as a DocumentSource."),
    visibility: Optional[str] = Field("private", description="Who will see it: private (default) | organization | public (owner only)."),
) -> str:
    """
    Queues a document at a public URL for ingestion by the Phase B worker (M3'). Validates the URL
    (SSRF guard) and enqueues; never fetches or parses here (decision P4: Docling runs only in the
    worker). Like register_website_source, reachable only from the UI's Add Source action, never
    from the LLM's chat tool list. Poll get_document_source_status for progress.
    """
    from ingestion.adapters.web_url import validate_public_url
    from worker.enqueue import EnqueueError, build_task, enqueue_document_ingestion
    from worker.status import status_key, status_record
    from schema_guard import DOCUMENT_INGEST_STATUS_QUEUED, DOCUMENT_INGEST_STATUS_TTL_SECONDS

    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    owner_error = _source_writer_error()
    if owner_error:
        return owner_error
    from schema_guard import SOURCE_VISIBILITY_DEFAULT, SOURCE_VISIBILITY_PUBLIC, PUBLIC_TENANT_ID
    visibility = (visibility or SOURCE_VISIBILITY_DEFAULT).strip().lower()
    visibility_error = _visibility_error(visibility)
    if visibility_error:
        return visibility_error
    user_id = user_id_var.get() or os.environ.get("OWNER_USER_ID") or ""
    if not user_id:
        return json.dumps({"error": "No owner_id available for this request."})
    url = (url or "").strip()
    try:
        validate_public_url(url)
    except ValueError as e:
        return tool_error_json(e)
    graph_tenant = PUBLIC_TENANT_ID if visibility == SOURCE_VISIBILITY_PUBLIC else tenant_id
    foreign_error = await asyncio.to_thread(_foreign_source_error, "DocumentSource", "uri", url, graph_tenant, user_id_var.get() or "")
    if foreign_error:
        return foreign_error
    try:
        result = await enqueue_document_ingestion(build_task(url, tenant_id, user_id, visibility=visibility))
    except EnqueueError as e:
        return tool_error_json(e)
    except Exception as e:
        print(f"Error in register_document_source: {e}")
        return json.dumps({"error": "Could not queue the document for ingestion."})
    if not result.get("duplicate"):
        try:
            await _redis.setex(status_key(tenant_id, url), DOCUMENT_INGEST_STATUS_TTL_SECONDS,
                               status_record(DOCUMENT_INGEST_STATUS_QUEUED, url))
        except Exception as e:
            print(f"register_document_source: status write failed (non-fatal): {e}")
    return json.dumps({"queued": True, "duplicate": bool(result.get("duplicate")), "url": url, "visibility": visibility,
                       "message": "Already queued — processing will finish shortly." if result.get("duplicate")
                       else "Queued. Text is usually searchable within a few minutes."})

@mcp.tool()
async def get_document_source_status(
    url: str = Field(description="The document URL passed to register_document_source.")
) -> str:
    """
    Ingestion progress for a document URL in this tenant: queued, running, done, unchanged or
    failed (from the worker's status record), plus the graph's view once a revision exists.
    UI-only, like register_document_source.
    """
    from worker.status import parse_status, status_key

    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    url = (url or "").strip()
    try:
        status = parse_status(await _redis.get(status_key(tenant_id, url)))
    except Exception as e:
        print(f"get_document_source_status: status read failed (non-fatal): {e}")
        status = None

    def _graph_view() -> dict:
        from neo4j_connection import get_driver
        from schema_guard import DESCRIPTION_STATUS_PENDING
        with get_driver().session() as session:
            rec = session.run(
                """MATCH (d:DocumentSource {tenant_id: $tenant_id, uri: $uri})
                   OPTIONAL MATCH (d)-[:HAS_SECTION]->(:Section {revision_id: d.current_snapshot_id})-[:HAS_BLOCK]->(b:ContentBlock)
                   RETURN d.node_id AS node_id, d.name AS name, d.page_count AS pages, d.last_synced_at AS last_synced_at,
                          count(b) AS blocks,
                          count(CASE WHEN b.description_status = $pending THEN 1 END) AS figures_pending""",
                tenant_id=tenant_id, uri=url, pending=DESCRIPTION_STATUS_PENDING).single()
            return dict(rec) if rec and rec["node_id"] else {}

    try:
        graph = await asyncio.to_thread(_graph_view)
    except Exception as e:
        print(f"get_document_source_status: graph lookup failed: {e}")
        graph = {}
    if not status and not graph:
        return json.dumps({"state": "unknown", "url": url})
    return json.dumps({**(status or {"state": "done", "url": url}), "graph": graph})

@mcp.tool()
async def search_enterprise_graph(
    keyword: str = Field(description="The search term to find across the graph (e.g., 'startup', 'BAML', 'Iceberg', 'Kafka')."),
    domain_intent: str = Field("all", description="The domain sandbox to search within. Allowed values: 'professional' (Resume), 'podcast' (Episodes/Chunks), 'federated' (External Silos), or 'all'."),
    wants_visual_map: bool = Field(False, description="Set to true if the user asks for a map, graph, overview, or visual landscape."),
    scoped_expansion: bool = Field(False, description="Internal — set automatically by the gateway for bridge/cross-domain entity queries. Do not set this based on user phrasing.")
) -> str:
    """
    Search for entities across the Universal Enterprise Graph.
    Acts as the main switchboard for all domain-specific subgraph routing.
    Use this when the user asks questions spanning Resume, Podcasts, or Federated Data Silos.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or "trial-user"
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    # Off the event loop (asyncio.to_thread): cross mode searches several domains in parallel (design §4.2).
    def _search() -> str:
        expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor,
                             allowed_ids=allowed_ids)
        try:
            return expert.search_enterprise_graph(keyword, requesting_user_id=user_id, wants_visual_map=wants_visual_map,
                                                  domain_intent=domain_intent, scoped_expansion=scoped_expansion)
        finally:
            expert.close()
    try:
        return await asyncio.to_thread(_search)
    except Exception as e:
        print(f"Error in search_enterprise_graph: {e}")
        return tool_error_json(e)

@mcp.tool()
async def bridges_between(
    pairs: List[List[str]] = Field(description="Gateway-internal (cross mode): pairs [from_node_id, to_node_id] to explain.")
) -> str:
    """
    Gateway-internal, not offered to the chat LLM (tool_policy CHAT_EXCLUDED_TOOLS). For each pair of known nodes, the
    shortest visible path between them (cross-domain design 2026-11-09 §4.2 step 3). Read-only; session-only links.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()

    def _pairs() -> str:
        expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor,
                             allowed_ids=allowed_ids)
        try:
            return expert.bridges_between(pairs)
        finally:
            expert.close()
    try:
        return await asyncio.to_thread(_pairs)
    except Exception as e:
        print(f"Error in bridges_between: {e}")
        return tool_error_json(e)

@mcp.tool()
async def explore_graph_schema() -> str:
    """
    Introspect the Neo4j database to find exactly what Node Labels and Relationships exist.
    Call this tool whenever you don't know the exact schema needed to write a Cypher query.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    schema_readable = schema_readable_var.get()
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.explore_graph_schema, schema_readable=schema_readable)
    except Exception as e:
        print(f"Error in explore_graph_schema: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def hybrid_discovery_tool(
    question: str = Field(description="The semantic query or question to search for."),
    k: Optional[int] = Field(5, description="Number of results to return. Default 5.")
) -> str:
    """
    Perform a native Hybrid Search (GraphRAG).
    Finds relevant chunks via vector search and automatically enriches them with
    Episode metadata and Participant names (Hosts/Guests) from the graph.
    
    Returns JSON with content, similarity, metadata, and participants.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.hybrid_discovery, question, k=k)
    except Exception as e:
        print(f"Error in hybrid_discovery_tool: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def get_cluster_context(
    node_id: Optional[str] = Field(None, description="The node_id (UUID, preferred) or elementId of the node to expand."),
    node_name: Optional[str] = Field(None, description="The 'name' property of the node (fallback)."),
    depth: Optional[int] = Field(1, description="The distance to traverse (1 for immediate neighbors, 2 for extended context). Default 1."),
    backbone_only: bool = Field(False, description="If true, only returns high-level landmarks (Companies, Categories, Hubs)."),
    domain: str = Field("all", description="The domain to filter results by: 'professional', 'podcast', or 'all'. Default 'all'.")
) -> str:
    """
    Fetch the semantic neighbors and relationships for a specific node by its node_id, elementId, or name.
    Use this for Directed Autonomy to proactively discover related nodes and hidden context.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.get_cluster_context, node_id=node_id, node_name=node_name, depth=depth, backbone_only=backbone_only, domain=domain)
    except Exception as e:
        print(f"Error in get_cluster_context: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def enumerate_bridge_sources(
    domain: str = Field("professional", description="Domain whose bridge_source_labels config to enumerate. Default 'professional'.")
) -> str:
    """
    Deterministically enumerate real cross-domain bridge-source candidates for a domain
    (type-filtered by domain_registry.py's bridge_source_labels config, e.g. ThoughtLeadership
    nodes for 'professional'). Not exposed to the LLM's own tool schema — called only by the
    gateway directly, before the LLM's turn on a cross_domain query, so a real, verified name
    list is always supplied rather than left for the LLM to search for and risk fabricating.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.enumerate_bridge_sources, domain=domain)
    except Exception as e:
        print(f"Error in enumerate_bridge_sources: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def person_work_items(
    person_node_ids: List[str] = Field(..., description="node_ids of the people named in a bridge question."),
    labels: List[str] = Field(..., description="Bridge-source kind labels to return (others are ignored)."),
    mode: str = Field("own_work", description="own_work (default: items the person made) or consumption (items the person learned from)."),
) -> str:
    """
    The items these people are directly linked to (outgoing links), for the gateway's bridge plan (design 2026-11-13 §10)
    and direction check (design 2026-12-15 §3.2). Read-only, filtered by the caller's access. Not exposed to the LLM's
    tool schema — called only by the gateway.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.person_work_items, person_node_ids=person_node_ids, labels=labels, mode=mode)
    except Exception as e:
        print(f"Error in person_work_items: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def connect_knowledge_on_demand(
    source_node_id: Optional[str] = Field(None, description="The node_id (UUID, preferred) or elementId of the source node."),
    source_node_name: Optional[str] = Field(None, description="The 'name' property of the source node (fallback)."),
    target_domain: str = Field("all", description="Domain to bridge INTO: 'podcast', 'professional', or 'all'."),
    min_anchors: int = Field(1, description="Accepted for backward compatibility; no longer used (bridges are single weighted paths, not anchor-count matches)."),
    limit: int = Field(default_factory=lambda: BRIDGE_DEFAULT_LIMIT, description=f"Maximum number of bridge targets to return. Default {BRIDGE_DEFAULT_LIMIT} (env-var configurable), capped at {BRIDGE_MAX_LIMIT}."),
    target_node_name: Optional[str] = Field(None, description="If you already know the specific target node the user is asking about (e.g. it's named literally in their question), pass its name here — it will be included in the results even if it wouldn't otherwise rank in the top `limit`. Exact match preferred, partial-name fallback."),
    query_context: Optional[str] = Field(None, description="The user's original question, verbatim. Improves ranking by favoring bridges through nodes whose names match words in the question — useful when no specific target is known."),
    target_domains: Optional[List[str]] = Field(None, description="Domains to bridge INTO, overriding target_domain: domain ids from list_bridge_domains and/or 'auto' (every domain the source does not belong to). The limit is split evenly across several domains."),
    domain_filter: Optional[List[str]] = Field(None, description="Bento panel only: after target_domains is resolved, search only these domains, each with its share of the limit (the panel runs one call per domain in parallel to show progress). Leave empty in chat."),
    visible_node_ids: Optional[List[str]] = Field(None, description="Bento panel only: node_ids already on screen; they are not returned as bridge targets (they may still connect a path). Leave empty in chat."),
    per_domain_limit: Optional[int] = Field(None, description="Gateway bridge stream only: with domain_filter, the limit for that domain instead of its share. Leave empty in chat.")
) -> str:
    """
    Discover virtual cross-domain knowledge bridges for a specific node without writing to Neo4j.
    Finds the shortest weighted path from the source node to each candidate node in the target
    domain — every relationship type is eligible (no relationship-type whitelist), so the source
    can be any node type: a ThoughtLeadership piece, a Company, a Person, a Project, etc. Path
    weight penalizes traversal through high-degree hub nodes, so prefer a specific, well-connected
    source (e.g. a ThoughtLeadership node from search_enterprise_graph) over a broad one (e.g. a
    Company) when one is available — the bridge is more likely to rank near the top of the results.
    source_node_name accepts a partial/paraphrased name (CONTAINS fallback), not just an exact match.
    Returns session-only virtual links rendered as gold dashed connections in the graph UI.
    Use this when the user asks how one domain influenced another, e.g.:
      - 'How did this thought leadership influence the Cortex-Drive project?'
      - 'What podcast episodes relate to this career project?'
      - 'Where did this hackathon work show up later?'
    Always pass query_context (the user's question). If the question names a specific target
    (a project, company, or system by name), also pass it as target_node_name so it's guaranteed
    to appear in the results.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    # Off the event loop (asyncio.to_thread, as for ingestion): the Neo4j calls are blocking, and the Bento
    # panel sends one call per domain in parallel (design 2026-11-09 §4.3) — on the event loop they ran one
    # after another (measured in production 2026-11-10: 4 parallel calls 4.4 s vs 1.3 s each).
    def _bridges() -> str:
        expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor,
                             allowed_ids=allowed_ids)
        try:
            return expert.connect_knowledge_on_demand(
                source_node_id=source_node_id,
                source_node_name=source_node_name,
                target_domain=target_domain,
                min_anchors=min_anchors,
                limit=limit,
                target_node_name=target_node_name,
                query_context=query_context,
                target_domains=target_domains,
                domain_filter=domain_filter,
                visible_node_ids=visible_node_ids,
                per_domain_limit=per_domain_limit,
            )
        finally:
            expert.close()
    try:
        return await asyncio.to_thread(_bridges)
    except Exception as e:
        print(f"Error in connect_knowledge_on_demand: {e}")
        return tool_error_json(e)

@mcp.tool()
async def list_bridge_domains() -> str:
    """
    List the domains a knowledge bridge can target (for the Bento panel's domain chips): id, display
    name, and whether the caller can see any node in each domain. Read-only; not offered to the chat LLM.
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(expert.list_bridge_domains)
    except Exception as e:
        print(f"Error in list_bridge_domains: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

@mcp.tool()
async def infer_context_on_demand(
    node_id: Optional[str] = Field(None, description="The node_id (UUID) or element_id of the node to explain."),
    node_name: Optional[str] = Field(None, description="The 'name' property of the node (fallback). Partial names are matched via CONTAINS."),
    query_context: Optional[str] = Field(None, description="The user's original question, verbatim. Prioritizes facts about neighbors whose names match words in the question.")
) -> str:
    """
    Explain WHY a node matters by reciting its structural position in the graph — the
    relationships it participates in, the named entities on the other end, their types and
    dates, and how central or peripheral it is. Use this when a node has no authored
    narrative or description of its own (a bare Technology, Concept, or Topic), or when the
    user asks "why does this matter", "why did this show up", or "what is this connected to".
    Returns FACTS ONLY — a deterministic recitation, no interpretation. Phrase them naturally
    in your answer but add nothing not present in `context_summary` / `context_facts`.
    Reads only; writes nothing to Neo4j and adds nothing to the rendered graph.

    Distinct from connect_knowledge_on_demand: that tool answers "how does A relate to B
    across domains" (multi-hop, cross-domain, renders gold dashed bridge links). This tool
    answers "what is A and why is it here" (1-hop, single node, renders nothing new).
    """
    tenant_id = tenant_id_var.get() or os.environ.get("TENANT_ID") or os.environ.get("TEST_TENANT") or "test-tenant"
    user_id = user_id_var.get() or ""
    guest_anchor = guest_share_anchor_var.get() or ""
    allowed_ids = await _get_current_allowed_ids()
    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=user_id, guest_share_anchor=guest_anchor, allowed_ids=allowed_ids)
    try:
        return await asyncio.to_thread(
            expert.infer_context_on_demand,
            node_id=node_id,
            node_name=node_name,
            query_context=query_context
        )
    except Exception as e:
        print(f"Error in infer_context_on_demand: {e}")
        return tool_error_json(e)
    finally:
        expert.close()

# Primary transport: stateless HTTP at MCP_HTTP_PATH (one POST per tool call; the gateway uses it). Its lifespan runs
# the session manager. The SSE routes (/sse, /messages/) stay for SSE clients and as the gateway's fallback
# (MCP_TRANSPORT=sse); identity still comes from each request's headers via TenantASGIMiddleware below.
app = mcp.streamable_http_app()
app.router.routes.extend(mcp.sse_app().routes)


def _check_neo4j_connectivity() -> dict:
    """Synchronous, tenant-agnostic Neo4j reachability check: a separate short-timeout driver + verify_connectivity(),
    not a query, so a hung or unreachable Aura fails the status check quickly (NEO4J_HEALTH_CHECK_TIMEOUT_S). Run off
    the event loop via asyncio.to_thread. Returns {"ok", "cause", "detail"} (neo4j_connection.connection_check);
    cause = tls | auth | network | unavailable."""
    from neo4j_connection import connection_check
    from domain_registry import NEO4J_HEALTH_CHECK_TIMEOUT_S
    return connection_check(timeout_s=NEO4J_HEALTH_CHECK_TIMEOUT_S)

async def health_check(request):
    """Reports MCP server liveness plus real Neo4j reachability — distinct from the
    gateway's own /health, which only confirms the gateway process is up. The frontend's
    System Health panel polls this (via the gateway's /api/system-status proxy) so the
    'Neo4j Cloud' status card reflects an actual connectivity check instead of mirroring
    the unrelated SSE-connection boolean.
    See documents/architecture/neo4j-status-indicator-design-2026-08-27.md."""
    try:
        check = await asyncio.to_thread(_check_neo4j_connectivity)
    except Exception as e:  # noqa: BLE001 — a bad NEO4J_* setting must still report, never crash the health route
        check = {"ok": False, "cause": "unavailable", "detail": type(e).__name__}
    if check["ok"]:
        return JSONResponse({"status": "ok", "neo4j": "up"})
    print(f"[HEALTH] Neo4j connectivity check failed: cause={check['cause']} ({check['detail']})")
    # cause (tls | auth | network | unavailable) says what failed; no hosts, users or secrets (S2-79).
    return JSONResponse({"status": "ok", "neo4j": "down", "neo4j_cause": check["cause"]})

app.add_route("/health", health_check, methods=["GET"])

from starlette.datastructures import QueryParams, Headers

class TenantASGIMiddleware:
    """ASGI middleware that extracts tenant_id and user_id from request headers."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        # Use Starlette helpers to parse headers and query params from scope
        headers = Headers(scope=scope)
        query_params = QueryParams(scope.get("query_string", b"").decode())

        # Extract tenant (org) identity
        tenant_id = (
            headers.get("x-clerk-org-id") or
            headers.get("x-tenant-id") or
            query_params.get("org_id") or
            query_params.get("tenant_id")
        )

        # Extract 'Schema Readable' permission header (set by Gateway for Admins)
        schema_readable = headers.get("x-schema-readable", "").lower() == "true"

        # Extract user identity
        user_id = (
            headers.get("x-user-id") or
            headers.get("x-clerk-user-id") or
            query_params.get("user_id")
        )

        # Gateway-assigned user type (owner | org_admin | org_member | collaborator | guest | trial)
        user_type = headers.get("x-user-type") or ""

        # Extract guest share anchor for URL-based stateless discovery
        guest_share_anchor = (
            headers.get("x-guest-share-anchor") or
            query_params.get("share_anchor")
        )

        # Resolve permissions from Redis (or Permify on cache miss)
        resolved_allowed_ids, perm_version = await _resolve_allowed_ids(
            (user_id or ""), (tenant_id or "")
        )

        tenant_token = tenant_id_var.set(tenant_id) if tenant_id else None
        user_token = user_id_var.set(user_id) if user_id else None
        schema_token = schema_readable_var.set(schema_readable)
        user_type_token = user_type_var.set(user_type)
        guest_anchor_token = guest_share_anchor_var.set(guest_share_anchor) if guest_share_anchor else None
        allowed_ids_token = allowed_ids_var.set(resolved_allowed_ids)
        perm_version_token = perm_version_var.set(perm_version)

        try:
            await self.app(scope, receive, send)
        finally:
            if tenant_token:
                tenant_id_var.reset(tenant_token)
            if user_token:
                user_id_var.reset(user_token)
            if guest_anchor_token:
                guest_share_anchor_var.reset(guest_anchor_token)
            allowed_ids_var.reset(allowed_ids_token)
            perm_version_var.reset(perm_version_token)
            schema_readable_var.reset(schema_token)
            user_type_var.reset(user_type_token)

app.add_middleware(TenantASGIMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

async def _serve(port: int):
    """Every tool runs its Neo4j work off the event loop (asyncio.to_thread), so a slow query never blocks new
    connections: validation 2026-11-12 saw two MCP handshakes hang 60 s while overlapping bridge runs held the loop.
    The work waits on Neo4j/Permify, not CPU, so the pool is larger than Python's default (cpu + 4 = 5 threads on a
    1-CPU instance)."""
    from concurrent.futures import ThreadPoolExecutor
    asyncio.get_running_loop().set_default_executor(
        ThreadPoolExecutor(max_workers=MCP_TOOL_THREADS, thread_name_prefix="mcp-tool"))
    await uvicorn.Server(uvicorn.Config(app, host="0.0.0.0", port=port)).serve()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    # Warm the shared Neo4j pool before the port opens, so Cloud Run sends traffic only to a warm instance.
    from neo4j_connection import warm as warm_neo4j
    print(f"[WARMUP] Neo4j pool {'ready' if warm_neo4j() else 'NOT ready'}")
    asyncio.run(_serve(port))
