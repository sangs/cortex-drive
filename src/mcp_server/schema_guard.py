from pydantic import BaseModel, Field, validator
from typing import List, Optional, Dict, Any
from datetime import datetime
import os

# --- Schema Constants ---

CORTEX_DRIVE_NODES = [
    'Podcast', 'Episode', 'Chunk', 'Topic', 
    'Concept', 'ReferenceLink', 'Person', 'Technology', 'Source'
]

PROJECT_GRAPH_NODES = [
    'Project', 'Purpose', 'Objective', 'Value', 'Benefit', 'Metric',
    'Outcome', 'SuccessCriteria', 'MeasurableResult', 'Approach',
    'Plan', 'Method', 'MethodStep', 'Tool', 'Timeline', 'Milestone',
    'Team', 'Role', 'Responsibility', 'Task', 'Deliverable', 'TeamMember',
    'Company', 'Degree', 'Institution', 'Skill', 'Category', 'PreparatoryNote',
    'Startup', 'Hackathon', 'Certification', 'Publication', 'OpenSource', 'SocialLearning',
    'ProfessionalEducation', 'Year',
    # Federated Knowledge Labels (FEDERATED_KNOWLEDGE_LABELS below): legal schema labels, but searched only by the
    # `federated` domain, never by career (D-19).
    'ExternalSilo', 'DataLake', 'GitHub', 'Confluence', 'TableMetadata', 'PageMetadata',
    # Thought leadership and community nodes created by the resume seeder
    'ThoughtLeadership', 'Community', 'Person'
]

# Federated silo labels (seed_federated_iceberg.py demo). They belong to the `federated` domain only. Until D-19
# (2026-11-30) career's node_set (PROJECT_GRAPH_NODES) let career search reach them, so the "Federated Knowledge Silos"
# Category appeared in unrelated career answers (AP-7).
FEDERATED_KNOWLEDGE_LABELS = ['ExternalSilo', 'DataLake', 'GitHub', 'Confluence', 'TableMetadata', 'PageMetadata']

SYSTEM_NODES = [
    '__MetaContext__'
]

# --- Universal Source Connector Constants (Phase A+) ---
# See documents/architecture/source-metadata-template-2026-08-19.md for the full design.
# NOTE: the design doc's Cypher sketches use a shared `:Source` label across all 5 source
# types. That label is already taken by SourceNode below (podcast/episode ingestion
# provenance — a different, narrower concept: "which file/URL/video did THIS transcript
# come from," 1:1 with an Episode). Reusing it here would collide. Each source-connector
# type is registered under its OWN distinct label instead; SOURCE_CONNECTOR_LABELS is the
# named list a query uses to address "any registered source" collectively, replacing what
# the design docs' shared label would have done. Only 'WebsiteSource' is implemented as of
# Phase A — the other four are named here so the full taxonomy is visible in one place, per
# Invariant 1 (named constants, not inline), even though their Pydantic models don't exist
# yet.
SOURCE_CONNECTOR_TYPES = ['database', 'website', 'doc_store', 'media', 'document_url']

SOURCE_CONNECTOR_LABELS = [
    'DatabaseSource', 'WebsiteSource', 'DocStoreSource', 'MediaSource', 'DocumentSource'
]

SOURCE_CONNECTOR_STATUSES = ['active', 'paused', 'error', 'deprecated']

# --- Raw Cypher tool guard (S2-20, AP-26; 2026-10-19) ---
# ExpertTools.run_cypher_query is owner-only, runs in a READ-access transaction (the database
# rejects writes), and is never offered to the chat LLM. These patterns are the second layer: a
# clear refusal before the query reaches the database. Matched case-insensitively on word boundaries.
RAW_CYPHER_WRITE_PATTERNS = [
    r'\bCREATE\b', r'\bMERGE\b', r'\bSET\b', r'\bDELETE\b', r'\bDETACH\b', r'\bREMOVE\b',
    r'\bDROP\b', r'\bFOREACH\b', r'\bLOAD\s+CSV\b', r'\bIN\s+TRANSACTIONS\b',
    r'\bCALL\s+dbms\.', r'\bCALL\s+db\.(create|drop|index|clearQueryCaches)', r'\bCALL\s+apoc\.',
    r'\bGRANT\b', r'\bREVOKE\b', r'\bDENY\b', r'\bALTER\b', r'\bTERMINATE\b', r'\bSTART\s+DATABASE\b',
    r'\bSTOP\s+DATABASE\b',
]
# Tenants whose nodes may appear in raw-Cypher results besides the caller's own (Invariant 9).
RAW_CYPHER_VISIBLE_TENANTS = ['SYSTEM', 'PUBLIC']

# --- Phase B documents (M2, 2026-10-06) ---
# documents/architecture/phase-b-document-ingestion-build-plan-2026-10-01.md and
# multimodal-document-processing-pipeline-2026-08-19.md §2/§9.
# Deliberately NOT in CORTEX_DRIVE_NODES / PROJECT_GRAPH_NODES yet: those lists drive the domain
# manifests and the manifest-contract test. These labels join the new `document` domain at M5
# (decision P2); until then no read path can return them.
DOCUMENT_GRAPH_NODES = ['DocumentSource', 'Section', 'ContentBlock']

# ContentBlock.type vocabulary. Mirrors parsing.structure_parser.ELEMENT_TYPES (a unit test keeps
# the two equal).
CONTENT_BLOCK_TYPES = [
    'heading', 'paragraph', 'list_item', 'table', 'figure', 'chart', 'caption',
    'code', 'formula', 'footnote', 'checkbox',
]
# Blocks the L2 visual describer works on (two-speed ingestion, federated design §1.3.8).
VISUAL_CONTENT_BLOCK_TYPES = ['figure', 'chart']

# Lifecycle of a visual block's description.
DESCRIPTION_STATUS_PENDING = 'pending'
DESCRIPTION_STATUS_DESCRIBED = 'described'
DESCRIPTION_STATUSES = [DESCRIPTION_STATUS_PENDING, DESCRIPTION_STATUS_DESCRIBED]

# Provenance of derived content (Invariant 11): text from the document's own layer, OCR, or a VLM.
DERIVED_BY_TEXT = 'text'
DERIVED_BY_OCR = 'ocr'
DERIVED_BY_VLM = 'vlm'
DERIVED_BY_VALUES = [DERIVED_BY_TEXT, DERIVED_BY_OCR, DERIVED_BY_VLM]

# DocumentSource → entity link types (document_extract.baml's DocumentRelationshipType).
# Every such link carries `snapshot_id`; links not re-asserted by a new snapshot are removed
# (entity lifecycle, build plan §1.3.3).
DOCUMENT_ENTITY_RELATIONSHIPS = ['DISCUSSES', 'COVERS_TECHNOLOGY', 'MENTIONS', 'HAS_REFERENCE', 'HAS_TOPIC']
# Links that are grounded to blocks by literal name match. Topics are themes, not literal mentions.
DOCUMENT_GROUNDED_RELATIONSHIPS = ['DISCUSSES', 'COVERS_TECHNOLOGY', 'MENTIONS']
# Entity labels a document can link to; only these are candidates for orphan cleanup.
DOCUMENT_ENTITY_LABELS = ['Concept', 'Technology', 'Person', 'ReferenceLink', 'Topic']

# Document ingestion tunables (IngestionEngine.process_document_source()).
DOCUMENT_EXTRACTION_WINDOW_CHARS = 60000   # text per ExtractDocumentGraph call; long documents are windowed and merged
DOCUMENT_EMBEDDING_BATCH_SIZE = 100        # ContentBlock texts per embeddings request
DOCUMENT_EMBEDDING_MODEL = 'text-embedding-3-small'
DOCUMENT_GROUNDING_MIN_NAME_CHARS = 3      # shorter entity names are not substring-grounded (too many false matches)
# Default link type per entity label when the extraction lists an entity without a relationship.
DOCUMENT_DEFAULT_ENTITY_RELATIONSHIP = {'Concept': 'DISCUSSES', 'Technology': 'COVERS_TECHNOLOGY', 'Person': 'MENTIONS',
                                        'Topic': 'HAS_TOPIC'}
# Topics: broad, reusable subject areas (user decision 2026-10-06). The tenant's existing topic names are
# offered to BAML so it reuses them; at most DOCUMENT_MAX_TOPICS are kept per document.
DOCUMENT_MAX_TOPICS = 5
DOCUMENT_TOPIC_CANDIDATES_LIMIT = 200

# --- Website fetching (ingestion/adapters/web_url.py via ingestion/safe_fetch.py; S2-21, 2026-10-20) ---
# Same limits trafilatura.fetch_url() applied (settings.cfg: MAX_FILE_SIZE, MIN_FILE_SIZE,
# DOWNLOAD_TIMEOUT, MAX_REDIRECTS), so moving to the SSRF-safe fetcher changes nothing else.
WEB_FETCH_MAX_BYTES = 20_000_000
WEB_FETCH_MIN_BYTES = 10
WEB_FETCH_TIMEOUT_SECONDS = 30
WEB_FETCH_MAX_REDIRECTS = 2
# WebsiteSource → entity links (web_extract.baml's WebRelationshipType + HAS_REFERENCE). Like documents,
# every link carries `snapshot_id`; links a new revision doesn't re-assert are removed, and entities left
# with no relationships are deleted (S2-30, 2026-10-20; same lifecycle as build plan §1.3.3).
WEB_ENTITY_RELATIONSHIPS = ['DISCUSSES', 'COVERS_TECHNOLOGY', 'MENTIONS', 'HAS_REFERENCE']
WEB_ENTITY_LABELS = ['Concept', 'Technology', 'Person', 'ReferenceLink']

# --- Phase B M3': ingestion worker + document-URL source (2026-10-08) ---
# Fetching (ingestion/adapters/document_url.py). Every redirect hop is re-validated against the
# SSRF guard, so these bound both size and the number of hops.
DOCUMENT_FETCH_MAX_BYTES = 50 * 1024 * 1024
DOCUMENT_FETCH_TIMEOUT_SECONDS = 60
DOCUMENT_FETCH_MAX_REDIRECTS = 5
DOCUMENT_FETCH_USER_AGENT = 'Cortex-Drive-Document-Ingest/1.0'
# Synchronous L2 (the user is waiting, "Add Source"): only documents up to this many pages get their
# figures described inline; larger ones keep description_status=pending for the stage-2 batch (M4').
DOCUMENT_SYNC_L2_MAX_PAGES = 30
DOCUMENT_SYNC_L2_MAX_FIGURES = 40          # cost cap per document on the synchronous path
DOCUMENT_FIGURE_MIN_AREA_FRACTION = 0.02   # skip icons/logos: figure bbox below this share of the page
# Stored as the description of figures that are only logos/icons/decoration (too small to describe, or
# judged decorative by L2): marks them done so they are never re-sent, and keeps them out of L3 extraction.
DOCUMENT_DECORATIVE_FIGURE_DESCRIPTION = '(decorative image)'
DOCUMENT_FIGURE_RENDER_SCALE = 2.0         # PDF points → pixels for figure crops (144 dpi)
DOCUMENT_FIGURE_CROP_MARGIN_POINTS = 6
# L2 visual describer (parsing/visual_describer.py): the model and effort the parser eval approved.
VISUAL_DESCRIBER_MODEL = 'claude-opus-5-5'
VISUAL_DESCRIBER_EFFORT = 'medium'
VISUAL_DESCRIBER_MAX_OUTPUT_TOKENS = 2000
VISUAL_DESCRIBER_TIMEOUT_SECONDS = 180
VISUAL_DESCRIBER_MAX_RETRIES = 2
# Ingestion job status (Redis, read by get_document_source_status). Never stored in the graph.
DOCUMENT_INGEST_STATUS_QUEUED = 'queued'
DOCUMENT_INGEST_STATUS_RUNNING = 'running'
DOCUMENT_INGEST_STATUS_DONE = 'done'
DOCUMENT_INGEST_STATUS_UNCHANGED = 'unchanged'
DOCUMENT_INGEST_STATUS_FAILED = 'failed'
DOCUMENT_INGEST_STATUSES = [DOCUMENT_INGEST_STATUS_QUEUED, DOCUMENT_INGEST_STATUS_RUNNING, DOCUMENT_INGEST_STATUS_DONE,
                            DOCUMENT_INGEST_STATUS_UNCHANGED, DOCUMENT_INGEST_STATUS_FAILED]
DOCUMENT_INGEST_STATUS_KEY_PREFIX = 'docingest'
DOCUMENT_INGEST_STATUS_TTL_SECONDS = 7 * 24 * 3600
# One worker per (tenant, document) at a time: a second run for the same document exits without
# touching the graph. Longer than the job's task timeout (2h) so a live run never loses its lock;
# the expiry frees the document if a run crashes without releasing it.
DOCUMENT_INGEST_JOB_TIMEOUT_SECONDS = 2 * 3600           # Cloud Run job task timeout (build-deploy-worker.sh reads it)
DOCUMENT_INGEST_LOCK_TTL_SECONDS = DOCUMENT_INGEST_JOB_TIMEOUT_SECONDS + 30 * 60
# Batch figure descriptions (M4', build plan §1.13; decisions M4-1..M4-4 approved 2026-10-20). Documents
# not eligible for the synchronous path get one Claude Message Batch (50% price) for their pending PDF
# figures; a "collect" run of the worker polls it through delayed Cloud Tasks and applies the results.
DOCUMENT_BATCH_L2_MAX_FIGURES = 300                # M4-3: cost cap per document per batch
DOCUMENT_BATCH_COLLECT_DELAY_SECONDS = 15 * 60     # M4-1: re-check an unfinished batch every 15 min
DOCUMENT_BATCH_COLLECT_GIVE_UP_SECONDS = 26 * 3600 # batches end within 24 h; stop polling after 26 h
DOCUMENT_BATCH_MAX_ATTEMPTS = 3                    # batches per revision: the first + up to 2 retries of failed figures
DOCUMENT_BATCH_KEY_PREFIX = 'docl2:batch'          # M4-2: Redis record per open batch (never in the graph)
DOCUMENT_BATCH_TTL_SECONDS = 30 * 24 * 3600        # batch results stay downloadable for 29 days
# Worker task modes (the DOCUMENT_TASK payload's "mode").
WORKER_MODE_INGEST = 'ingest'                      # stage 1 (+ synchronous L2 or batch submit)
WORKER_MODE_COLLECT = 'collect'                    # poll a batch; apply results when it ends
WORKER_MODE_DESCRIBE_PENDING = 'describe_pending'  # re-submit still-pending figures of the current revision
WORKER_MODES = [WORKER_MODE_INGEST, WORKER_MODE_COLLECT, WORKER_MODE_DESCRIBE_PENDING]
# Figure descriptions for an ingest task (the payload's "l2"). auto: synchronous for PDFs up to
# DOCUMENT_SYNC_L2_MAX_PAGES, a batch otherwise; batch: always a batch; off: no Claude calls (figures stay
# pending). Legacy "sync_l2": false means off, so older commands can never start spending.
L2_MODE_AUTO = 'auto'
L2_MODE_BATCH = 'batch'
L2_MODE_OFF = 'off'
L2_MODES = [L2_MODE_AUTO, L2_MODE_BATCH, L2_MODE_OFF]
# Entity catalog freshness (S2-60): a per-tenant counter bumped whenever a source's title is added (and,
# in future, removed). The gateway re-reads the routing catalog for a tenant when its counter changes.
# Any code path that adds or removes a document/website source MUST bump it (entity_catalog.bump_version).
ENTITY_CATALOG_VERSION_KEY_PREFIX = 'entcat_version'
# Short names for sources (S2-60 §9): the title part before one of these separators ("BERT: Pre-training…"
# → "BERT"), used for routing only next to a document word (gateway intent_keywords.js).
SOURCE_SHORT_NAME_SEPARATORS = [':', ' - ', ' — ', ' – ']
SOURCE_SHORT_NAME_MIN_CHARS = 3
# Test tenants (tests/test_tenant.py): the worker never writes Permify tuples for them (user rule).
TEST_TENANT_ID_PREFIX = 'cortex-test-'

# --- Discovery Logic Constants (Landmarks) ---
# High-Fidelity backbone nodes that serve as the primary landmarks in discovery.
# These appear as prominent "Sun" nodes in the initial graph expansion.
BACKBONE_LANDMARKS = [
    'Category', 
    'Company', 
    'Startup', 
    'Hackathon', 
    'ThoughtLeadership', 
    'Institution', 
    'Degree', 
    'Certification', 
    'Podcast', 
    'Publication',
    'Role',
    'Year'
]

CORTEX_DRIVE_RELATIONSHIPS = [
    'BELONGS_TO_EPISODE', 'COVERED_BY_EPISODE', 'COVERS_CONCEPT',
    'COVERS_TECHNOLOGY', 'GUEST_ON', 'HAS_CHUNK', 'HAS_EPISODE',
    'HAS_REFERENCE_LINK', 'HAS_TOPIC', 'HOSTS', 'INTERVIEWED_BY',
    'IS_SIMILAR', 'LEARNING_FROM',
    # Deprecated: 'IS_A_GUEST' replaced by 'GUEST_ON'
    # Deprecated: 'IS_A_HOST' replaced by 'HOSTS'
    'LISTENS_TO', 'LISTENS_TO_EPISODE', 'MENTIONED',
    'SEMANTICALLY_SIMILAR_KNN', 'SIMILAR', 'SUBSCRIBES_TO',
    'HAS_SOURCE', 'CONTAINS', 'BELONGS_TO_SOURCE'
]

# Similarity links: added by jobs that join look-alike nodes, not stated facts (cross-domain design
# 2026-11-09 §4.3, measured 2026-11-09: 76 % of all relationships). Bridges v2 leave them out of hub degree,
# allow at most one per path and rank it lower. Checked against every relationship type in the graph
# 2026-11-10; SIMILAR and IS_SIMILAR overlap only partly (2,022 of 5,704 SIMILAR rows), so both are listed.
SIMILARITY_RELATIONSHIPS = ['IS_SIMILAR', 'SIMILAR', 'SEMANTICALLY_SIMILAR_KNN']

# Own work: a person's link to their own work (authored a talk, held a role on a project, contributed, led,
# is building). A bridge whose first hop from the source goes to a Person by one of these runs through the
# source's own author/owner (P4, "the talk connects to its author"); such paths collapse into one
# "same author" line (design 2026-11-09 §4.3). Listening/subscribing is not own work.
# Consumption: a person listening to, subscribing to or learning from content. Not their own work — excluded when
# the routing catalog decides which domains a person's work lives in (routing v2, design 2026-11-09 §4.1).
CONSUMPTION_RELATIONSHIPS = ['LISTENS_TO', 'LISTENS_TO_EPISODE', 'SUBSCRIBES_TO', 'LEARNING_FROM']

OWN_WORK_RELATIONSHIPS = ['AUTHORED', 'CO_AUTHORED', 'CREATED', 'HELD_ROLE', 'CONTRIBUTED_TO', 'LED',
                          'CURRENTLY_BUILDING']

# Relationships permitted in neighbor-traversal Cypher queries (used in _fragment_neighbor_aggregation
# and expand_node_topology). Add new relationship types here — never hardcode them in expert_tools.py.
TRAVERSAL_RELATIONSHIPS = [
    # Career domain — HAS_ACCESS removed: authorization is now Permify-only (Invariant 9)
    'HELD_ROLE', 'AT', 'CONTRIBUTED_TO', 'PARTICIPATED_IN',
    'EARNED_DEGREE', 'FROM_INSTITUTION', 'HAS_SKILL', 'CONTAINS',
    'HAS_REFERENCE', 'BUILT_DURING', 'FEATURE_GUEST',
    'AUTHORED', 'CO_AUTHORED', 'PUBLISHED_BY',
    # Private notes — traversable by owner; Permify is_private attribute enforces non-owner exclusion
    'HAS_PRIVATE_NOTE',
    # Current work — CURRENTLY_BUILDING connects Person to the active Project node (e.g. Cortex-Drive)
    'CURRENTLY_BUILDING',
    # Education relationships (used by seeder for Degree / Certification / ProfessionalEducation)
    'GRADUATED_FROM', 'STUDIED_AT', 'CERTIFIED_BY',
    # Certification -> the ThoughtLeadership/Publication it was awarded for (distinct credential,
    # cross-referenced so the two entities aren't structurally disconnected)
    'AWARDED_FOR',
    # Similarity / cross-domain
    'SIMILAR', 'IS_SIMILAR', 'DISCUSSES', 'MENTIONS', 'COVERS',
    # Podcast domain
    'HAS_TOPIC', 'COVERS_TECHNOLOGY', 'DISCUSSES_CONCEPT',
    'HAS_EPISODE', 'HOSTS', 'GUEST_ON', 'INTERVIEWED_BY',
    # Leadership / portfolio
    'LED', 'HAS_PORTFOLIO',
    # Universal Source Connector (Phase A+)
    'HAS_SNAPSHOT',
]

PROJECT_GRAPH_RELATIONSHIPS = [
    'HAS_PURPOSE', 'DELIVERS', 'USES_TECH', 'USES_APPROACH', 'INVOLVES',
    'HAS_OBJECTIVE', 'DEFINES_OUTCOMES', 'HAS_BENEFIT', 'MEASURED_BY',
    'HAS_CRITERIA', 'HAS_RESULTS', 'HAS_PLAN', 'USES_METHOD', 'USES_TOOL',
    'HAS_TIMELINE', 'HAS_MILESTONES', 'HAS_STEP', 'HAS_ROLE', 'INCLUDES',
    'RESPONSIBLE_FOR', 'HAS_TASK', 'HAS_DELIVERABLE',
    'HELD_ROLE', 'AT', 'CONTRIBUTED_TO', 'WORKED_AT',
    'EARNED_DEGREE', 'FROM_INSTITUTION', 'HAS_SKILL',
    'PARTICIPATED_IN', 'BUILT_DURING', 'AUTHORED', 'CO_AUTHORED', 'EARNED', 'LED',
    'DERIVED_FROM', 'ACTIVE_DURING',
    # Private notes — composition edge from Project/TL/Hackathon to PreparatoryNote
    'HAS_PRIVATE_NOTE',
    # Federated Discovery Relationships
    'STORES', 'FEDERATED_TO', 'DOCUMENTED_BY'
]

# Subset of relationships that carry downward permission inheritance in Permify.
# Test: "If the parent node is deleted, should the child cease to exist?"
# Only YES answers belong here. Back-edges, activity links, and semantic refs are excluded.
# Used by: bootstrap_parent_tuples.py, ingestion_engine._register_parent_tuples(),
#          POST /api/share/infer BFS traversal.
# Source of truth: documents/daily_logs/daily_log-2026-06-29.md (Phase 0 query results)
COMPOSITION_RELATIONSHIPS = [
    # Podcast domain — downward content hierarchy
    'HAS_EPISODE',       # Podcast → Episode (6 live edges)
    'HAS_SOURCE',        # Episode → Source (6 live edges)
    'CONTAINS',          # Source → Chunk (208 org-tenant edges); SYSTEM-parent edges excluded by bootstrap guard
    # Owned reference/note content — ceases to exist without parent
    'HAS_REFERENCE',     # ThoughtLeadership/Project/Hackathon → ReferenceLink (5 live edges)
    'HAS_PRIVATE_NOTE',  # Project/ThoughtLeadership/Hackathon → PreparatoryNote (24 live org edges)
    # Universal Source Connector (Phase A+) — a SourceSnapshot has no independent
    # existence without its parent Source; deleting the Source should cascade.
    'HAS_SNAPSHOT',
    # Phase B documents (M2) — a Section has no existence without its DocumentSource,
    # and a ContentBlock none without its Section.
    'HAS_SECTION',
    'HAS_BLOCK',
]

# A DocumentSource's outline: its Section children (Bento panel "Outline" section, design 2026-11-03 §4).
DOCUMENT_OUTLINE_RELATIONSHIP = 'HAS_SECTION'

# Relationships confirmed as NON-composition. Listed explicitly so future code review
# can verify no new composition edge has been silently added to TRAVERSAL_RELATIONSHIPS.
NON_COMPOSITION_RELATIONSHIPS = [
    # Back-edge — reverse direction of CONTAINS, never carries downward inheritance
    'BELONGS_TO_SOURCE',
    # Activity/participation — actor exists independently of subject
    'CONTRIBUTED_TO', 'PARTICIPATED_IN', 'HELD_ROLE', 'AUTHORED', 'CO_AUTHORED',
    'LED', 'CREATED', 'CURRENTLY_BUILDING', 'WORKED_AT',
    # Career achievement — achievement node exists independently of the person
    'GRADUATED_FROM', 'CERTIFIED_BY', 'STUDIED_AT',
    # Semantic/reference — cross-domain, never ownership
    'SIMILAR', 'IS_SIMILAR', 'SEMANTICALLY_SIMILAR_KNN', 'DISCUSSES',
    'COVERS_TECHNOLOGY', 'HAS_TOPIC', 'MENTIONED', 'COVERS', 'IS_A',
    # Navigation/identity — structural identity, not ownership
    'HAS_PORTFOLIO', 'REPRESENTS', 'AT', 'FEATURE_GUEST',
    'HOSTS', 'GUEST_ON', 'INTERVIEWED_BY',
    # Phase B documents (M2) — ContentBlock → entity it mentions; the entity exists independently.
    'GROUNDED_TO',
]

class Neo4jBaseModel(BaseModel):
    """Base model for all entries in CortexDrive Neo4j database."""
    tenant_id: str = Field(..., description="The Clerk Organization ID for data isolation.")
    metadata: Dict[str, Any] = Field(default_factory=dict, description="Generic metadata store.")

    @validator('tenant_id')
    def tenant_id_must_be_clerk_org(cls, v):
        primary_tenant = os.environ.get("TENANT_ID")
        fallback_tenant = os.environ.get("TEST_TENANT", "test-tenant")
        
        # Allow if it's a Clerk ID, or matches the primary config, or matches the fallback config
        if v.startswith('org_'):
            return v
        if v == primary_tenant or v == fallback_tenant or v == "test-tenant":
            return v
            
        raise ValueError(
            f"tenant_id must be a valid Clerk Organization ID (org_...) or match configured IDs. "
            f"Current primary: {primary_tenant}, fallback: {fallback_tenant}"
        )

class EmbeddableNodeMixin(BaseModel):
    """Mixed into node models whose label is in domain_registry.EMBEDDABLE_LABELS
    (2026-09-04) — see documents/architecture/node-metadata-embedding-hybrid-retrieval-2026-09-04.md.
    `metadata_embedding` vectorizes name + description + tags ONLY, never a node's full content —
    deliberately named apart from ChunkNode.embedding (full transcript text) to keep that
    distinction unambiguous. Optional because most existing nodes don't have one yet; populated by
    scripts/backfill_node_embeddings.py (idempotent reconciliation, not a validate_upsert()-time
    write — see the design doc §2.5 for why a single write-path hook isn't reliable here)."""
    metadata_embedding: Optional[List[float]] = Field(
        None, description="1536-dim text-embedding-3-small vector of name+description+tags only."
    )

class EpisodeNode(Neo4jBaseModel):
    """Schema for Episode nodes."""
    name: str = Field(..., description="The title of the podcast episode.")
    number: int = Field(..., description="Episode number.")
    link: Optional[str] = Field(None, description="URL to the episode source.")
    description: Optional[str] = None
    published_date: Optional[str] = Field(None, description="Date the episode was published.")

class ChunkNode(Neo4jBaseModel):
    """Schema for text chunks extracted from transcripts."""
    text: str = Field(..., min_length=1, description="The transcript text segment.")
    embedding: List[float] = Field(..., description="Vector representation of the chunk text.")
    order: int = Field(..., description="Sequence order within the episode.")
    startTime: Optional[int] = Field(None, description="Start time offset in seconds.")
    endTime: Optional[int] = Field(None, description="End time offset in seconds.")
    
    @validator('embedding')
    def validate_embedding_dimensions(cls, v):
        # standard text-embedding-ada-002 is 1536
        if len(v) != 1536:
            # We log a warning but allow it for other models (e.g. Gemini)
            # but usually, inconsistency here breaks kNN
            pass
        return v
    
class SourceNode(Neo4jBaseModel):
    """Schema for data sources (Local files, URLs, YouTube videos, etc)."""
    type: str = Field(..., description="Adapter source type e.g., LocalFile, URL, YouTube")
    fileName: Optional[str] = Field(None, description="Original file name if applicable.")
    fileSource: Optional[str] = Field(None, description="Origin source identifier (e.g. ep1654).")
    ingestedAt: Optional[str] = Field(None, description="Datetime of ingestion.")
    url: Optional[str] = Field(None, description="Web URL if ingested from web.")
    videoId: Optional[str] = Field(None, description="YouTube Video ID if applicable.")
    

class TopicNode(Neo4jBaseModel):
    """Schema for inferred Topics."""
    name: str = Field(..., description="Name of the topic/theme.")
    summary: Optional[str] = None
    importance: float = Field(0.0, description="Inferred importance score.")

class PersonNode(Neo4jBaseModel, EmbeddableNodeMixin):
    """Schema for Hosts/Guests/Listeners."""
    name: str = Field(..., description="Full name of the person.")
    role: Optional[str] = None # Host, Guest, Researcher
    # True for exactly one Person node per tenant — the default subject of that tenant's
    # career backbone (get_cluster_context's ExpertTools._resolve_primary_subject fallback,
    # used only when a caller doesn't name a specific person). Added 2026-09-14 to replace a
    # hardcoded literal name in the gateway's backbone auto-inject. See
    # auth-derived-identity-and-bridge-source-config-design-2026-09-12.md §3.
    is_primary_subject: Optional[bool] = None

class PodcastNode(Neo4jBaseModel):
    """Schema for Podcast nodes."""
    title: str = Field(..., description="The title of the podcast.")
    id: str = Field(..., description="Unique ID for the podcast.")

class ReferenceLinkNode(Neo4jBaseModel):
    """Schema for ReferenceLink nodes."""
    text: str = Field(..., description="Link display text.")
    url: str = Field(..., description="The actual URL.")

class TechnologyNode(Neo4jBaseModel, EmbeddableNodeMixin):
    """Schema for Technology mentioned in episodes."""
    name: str = Field(..., description="Name of the technology.")

class ConceptNode(Neo4jBaseModel, EmbeddableNodeMixin):
    """Schema for Concepts mentioned in episodes."""
    name: str = Field(..., description="Name of the concept.")
    description: Optional[str] = None

class GenericProjectNode(Neo4jBaseModel, EmbeddableNodeMixin):
    """Generic schema for project-related components. Also backs Role/Startup/Hackathon/
    Certification/Publication/OpenSource/SocialLearning/etc — see schema_guard.validate_upsert's
    model_map. All are EMBEDDABLE_LABELS-eligible via this one shared model."""
    text: Optional[str] = None
    name: Optional[str] = None
    description: Optional[str] = None
    link: Optional[str] = None

class InfrastructureNode(Neo4jBaseModel):
    """Schema for system/infrastructure nodes like __MetaContext__."""
    useCase: Optional[str] = None
    context: Optional[str] = None
    version: Optional[int] = None

class CompanyNode(Neo4jBaseModel, EmbeddableNodeMixin):
    """Schema for Company or Organization nodes."""
    name: str = Field(..., description="Name of the company or organization.")
    industry: Optional[str] = None
    description: Optional[str] = None

class InstitutionNode(Neo4jBaseModel, EmbeddableNodeMixin):
    """Schema for Educational Institutions."""
    name: str = Field(..., description="Name of the university/institution.")
    location: Optional[str] = None

class DegreeNode(Neo4jBaseModel):
    """Schema for degrees earned."""
    name: str = Field(..., description="Name of the degree.")
    year: str = Field(..., description="Graduation year.")

class SkillNode(Neo4jBaseModel, EmbeddableNodeMixin):
    """Schema for technical and soft skills."""
    name: str = Field(..., description="Name of the skill.")
    category: Optional[str] = None

class ExternalSiloNode(Neo4jBaseModel):
    """Schema for External Silos (S3, GitHub, Confluence)."""
    name: str = Field(..., description="The unique identifier or URL of the silo.")
    type: str = Field(..., description="The type of silo (e.g., ObjectStore, VCS, Wiki).")
    provider: Optional[str] = None
    region: Optional[str] = None
    description: Optional[str] = None
    isIceberg: bool = Field(False, description="Whether this silo follows the Iceberg metadata pattern.")

class TableMetadataNode(Neo4jBaseModel):
    """Schema for Iceberg Table Metadata."""
    name: str = Field(..., description="The table name.")
    format: str = Field("Iceberg")
    partitioning: Optional[str] = None

class PageMetadataNode(Neo4jBaseModel):
    """Schema for Wiki/Page Metadata."""
    name: str = Field(..., description="The page title.")
    pageId: Optional[str] = None
    status: Optional[str] = None

# --- Universal Source Connector Models (Phase A+) ---
# See documents/architecture/source-metadata-template-2026-08-19.md §2 and
# documents/architecture/phase-a-web-url-adapter-design-2026-08-19.md for the full design.
# SourceBaseModel is NOT its own Neo4j label — each concrete type below inherits its
# fields via Python class inheritance and is registered under its own single Neo4j label
# (see SOURCE_CONNECTOR_LABELS above for why, not a shared `:Source` label).

class SourceBaseModel(Neo4jBaseModel):
    """Shared fields for every Universal Source Connector type. Not instantiated directly —
    each concrete <Type>Source class below inherits these fields.

    NOTE: no `source_id`/identity field is declared here, by design — matching this
    repo's established convention (EpisodeNode, CompanyNode, etc. don't declare `node_id`
    in Pydantic either). `node_id` is a stable UUID set at the Cypher level via
    `ON CREATE SET s.node_id = randomUUID()`, entirely outside Pydantic validation, and is
    what every ID-based lookup in expert_tools.py (get_node_details, get_cluster_context,
    connect_knowledge_on_demand — all match on literal `n.node_id`) actually keys on. An
    earlier draft of this model declared `source_id` as a required Pydantic field, which
    would have made these nodes invisible to every existing ID-based lookup tool — caught
    and corrected before the write path was built against it."""
    source_type: str = Field(..., description=f"One of {SOURCE_CONNECTOR_TYPES}.")
    name: str = Field(..., description="Human-readable label.")
    description: Optional[str] = None
    uri: str = Field(..., description="Canonical locator (connection alias, URL, file path). Never a raw credential or connection string with embedded secrets.")
    owner_id: str = Field(..., description="Clerk user ID of the registering user.")
    status: str = Field("active", description=f"One of {SOURCE_CONNECTOR_STATUSES}.")
    metadata_schema_version: int = Field(1, description="Version of this Pydantic template shape — bumped when a Layer 1/2 model gains or loses a field.")
    current_snapshot_id: Optional[str] = Field(None, description="Pointer to the current SourceSnapshot's node_id — the Iceberg 'current' pointer.")
    credential_ref_id: Optional[str] = Field(None, description="Pointer to a CredentialRef node. Null if the source needs no auth.")
    primary_content_category: Optional[str] = Field(None, description="Coarse content-classification hint, set at registration time if known upfront. Fine-grained per-document classification is a later phase, not populated by Phase A.")
    visibility: Optional[str] = Field(None, description="private | organization | public — chosen when the source was added (S2-44 / M5-11). Null on sources added before 2026-10-26 (organization-wide).")
    last_synced_at: Optional[str] = Field(None, description="ISO datetime of the last successful sync.")
    sync_frequency: Optional[str] = Field(None, description="For scheduled sources only.")
    error_message: Optional[str] = Field(None, description="Last error, only populated when status = error.")

    @validator('source_type')
    def source_type_must_be_known(cls, v):
        if v not in SOURCE_CONNECTOR_TYPES:
            raise ValueError(f"source_type must be one of {SOURCE_CONNECTOR_TYPES}, got '{v}'")
        return v

    @validator('status')
    def status_must_be_known(cls, v):
        if v not in SOURCE_CONNECTOR_STATUSES:
            raise ValueError(f"status must be one of {SOURCE_CONNECTOR_STATUSES}, got '{v}'")
        return v

class WebsiteSource(SourceBaseModel, EmbeddableNodeMixin):
    """Schema for Phase A (unauthenticated) / Phase A.5 (authenticated) web URL sources."""
    base_url: str = Field(..., description="The registered URL.")
    requires_auth: bool = Field(False, description="False for Phase A; True distinguishes Phase A.5 sources.")
    auth_type: Optional[str] = Field(None, description="none | basic | oauth | session_cookie — null for Phase A.")
    crawl_scope: str = Field("single_page", description="single_page | subdomain | allowlist")
    content_type_hint: Optional[str] = Field(None, description="article | wiki | dashboard | spa")
    extraction_method: str = Field("trafilatura", description="trafilatura | firecrawl | jina_reader")
    robots_txt_compliant: bool = Field(True)

    @validator('crawl_scope')
    def crawl_scope_must_be_known(cls, v):
        allowed = ['single_page', 'subdomain', 'allowlist']
        if v not in allowed:
            raise ValueError(f"crawl_scope must be one of {allowed}, got '{v}'")
        return v

    @validator('extraction_method')
    def extraction_method_must_be_known(cls, v):
        allowed = ['trafilatura', 'firecrawl', 'jina_reader']
        if v not in allowed:
            raise ValueError(f"extraction_method must be one of {allowed}, got '{v}'")
        return v

class SourceSnapshot(Neo4jBaseModel):
    """Iceberg-style content versioning for Universal Source Connector sources — one node
    per fetch that actually changed content, linked via HAS_SNAPSHOT. Exactly one
    is_current=True snapshot per source at any time.

    No `snapshot_id` field, by the same convention as SourceBaseModel above — identity is
    `node_id`, set via `ON CREATE SET snap.node_id = randomUUID()` at the Cypher level."""
    content_hash: str = Field(..., description="SHA-256 of the extracted/parsed content.")
    metadata_schema_version: int = Field(..., description="Which SourceBaseModel/WebsiteSource template version this snapshot conforms to.")
    fetched_at: str = Field(..., description="ISO datetime of this fetch.")
    is_current: bool = Field(..., description="Exactly one True per source at any time.")
    change_summary: Optional[str] = Field(None, description="Optional human-readable note on what changed.")
    image_urls: Optional[List[str]] = Field(None, description="<img> URLs captured from this fetch's raw HTML, for direct display without re-fetching. Hotlinked to the original host — Cortex-Drive stores the reference only, never the binary content.")


class DocumentSource(SourceBaseModel, EmbeddableNodeMixin):
    """Phase B document source (PDF/DOCX/PPTX). Same identity convention as WebsiteSource:
    `node_id` is set at the Cypher level, never declared here."""
    mime_type: str = Field(..., description="MIME type of the fetched bytes.")
    filename: Optional[str] = Field(None, description="Original file name, if known.")
    page_count: Optional[int] = Field(None, description="Pages (PDF) or slides (PPTX); None for DOCX.")
    extraction_method: str = Field("docling", description="L1 StructureParser that produced the blocks.")
    http_etag: Optional[str] = Field(None, description="ETag from the last fetch; a cheap has_changed() check before hashing.")
    http_last_modified: Optional[str] = Field(None, description="Last-Modified from the last fetch (same use as http_etag).")


class SectionNode(Neo4jBaseModel):
    """A heading-delimited section of a document revision (from the parser's heading hierarchy)."""
    title: str = Field(..., description="Heading text; the document title for the root section.")
    level: int = Field(..., description="Heading level (0 = document title / root).")
    order: int = Field(..., description="Position of this section within the document.")
    revision_id: str = Field(..., description="node_id of the SourceSnapshot this section belongs to.")
    page_start: Optional[int] = None


class ContentBlockNode(Neo4jBaseModel):
    """One parser element (paragraph, table, figure...) of a document revision — the chunking and
    grounding unit (pipeline doc §9.2). Bbox comes from the L1 parser, never from an LLM."""
    type: str = Field(..., description=f"One of {CONTENT_BLOCK_TYPES}.")
    text: str = Field("", description="Element text (tables: markdown; figures: caption + text inside the figure).")
    order: int = Field(..., description="Position within the document.")
    revision_id: str = Field(..., description="node_id of the SourceSnapshot this block belongs to.")
    page: Optional[int] = Field(None, description="1-based page/slide number; None for DOCX.")
    bbox: Optional[List[float]] = Field(None, description="[x0, y0, x1, y1], top-left origin, points.")
    section_path: List[str] = Field(default_factory=list)
    cells_json: Optional[str] = Field(None, description="Tables only: JSON grid, header row first.")
    description: Optional[str] = Field(None, description="Visual blocks: L2 description (derived_by=vlm).")
    description_status: Optional[str] = Field(None, description=f"Visual blocks only: one of {DESCRIPTION_STATUSES}.")
    derived_by: str = Field(DERIVED_BY_TEXT, description=f"One of {DERIVED_BY_VALUES}.")
    embedding: Optional[List[float]] = Field(None, description="1536-dim text-embedding-3-small of the block text.")

    @validator('type')
    def type_must_be_known(cls, v):
        if v not in CONTENT_BLOCK_TYPES:
            raise ValueError(f"type must be one of {CONTENT_BLOCK_TYPES}, got '{v}'")
        return v

    @validator('bbox')
    def bbox_has_four_numbers(cls, v):
        if v is not None and len(v) != 4:
            raise ValueError("bbox must be [x0, y0, x1, y1]")
        return v

    @validator('description_status')
    def description_status_known(cls, v):
        if v is not None and v not in DESCRIPTION_STATUSES:
            raise ValueError(f"description_status must be one of {DESCRIPTION_STATUSES}")
        return v

    @validator('derived_by')
    def derived_by_known(cls, v):
        if v not in DERIVED_BY_VALUES:
            raise ValueError(f"derived_by must be one of {DERIVED_BY_VALUES}")
        return v

def validate_upsert(label: str, data: Dict[str, Any]):
    """
    Validation gate to be called before any Neo4j CREATE/MERGE.
    """
    model_map = {
        'Podcast': PodcastNode,
        'Episode': EpisodeNode,
        'Chunk': ChunkNode,
        'Topic': TopicNode,
        'Person': PersonNode,
        'ReferenceLink': ReferenceLinkNode,
        'Technology': TechnologyNode,
        'Concept': ConceptNode,
        'Source': SourceNode,
        # Project Graph Labels
        'Project': GenericProjectNode,
        'Purpose': GenericProjectNode,
        'Objective': GenericProjectNode,
        'Value': GenericProjectNode,
        'Benefit': GenericProjectNode,
        'Metric': GenericProjectNode,
        'Outcome': GenericProjectNode,
        'SuccessCriteria': GenericProjectNode,
        'MeasurableResult': GenericProjectNode,
        'Approach': GenericProjectNode,
        'Plan': GenericProjectNode,
        'Method': GenericProjectNode,
        'MethodStep': GenericProjectNode,
        'Tool': GenericProjectNode,
        'Timeline': GenericProjectNode,
        'Milestone': GenericProjectNode,
        'Team': GenericProjectNode,
        'Role': GenericProjectNode,
        'Responsibility': GenericProjectNode,
        'Task': GenericProjectNode,
        'Deliverable': GenericProjectNode,
        'TeamMember': GenericProjectNode,
        'Company': CompanyNode,
        'Degree': DegreeNode,
        'Institution': InstitutionNode,
        'Skill': SkillNode,
        'Startup': GenericProjectNode,
        'Hackathon': GenericProjectNode,
        'Certification': GenericProjectNode,
        'Publication': GenericProjectNode,
        'OpenSource': GenericProjectNode,
        'SocialLearning': GenericProjectNode,
        'Category': GenericProjectNode,
        'Year': GenericProjectNode,
        # Federated Models
        'ExternalSilo': ExternalSiloNode,
        'DataLake': ExternalSiloNode,
        'GitHub': ExternalSiloNode,
        'Confluence': ExternalSiloNode,
        'TableMetadata': TableMetadataNode,
        'PageMetadata': PageMetadataNode,
        # Universal Source Connector Models (Phase A+) — see SOURCE_CONNECTOR_LABELS above
        'WebsiteSource': WebsiteSource,
        'SourceSnapshot': SourceSnapshot,
        # Phase B documents (M2) — see DOCUMENT_GRAPH_NODES
        'DocumentSource': DocumentSource,
        'Section': SectionNode,
        'ContentBlock': ContentBlockNode,
        # System/Infrastructure
        '__MetaContext__': InfrastructureNode
    }
    
    if label not in model_map:
        raise ValueError(f"Unknown node label: {label}. Please use a label defined in the schema guard.")
        
    return model_map[label](**data)

# Which raw node properties a caller gets back (S2-98, 2026-11-20; documents/security/node-property-exposure-design-2026-11-20.md).
# Read by property_policy.visible_properties for get_node_details and expand_node_topology.
# - Never returned to anyone: vectors (any key ending in one of these suffixes). They are internal and large.
# - Everyone except the tenant owner and internal calls (guest links, members, collaborators) gets ONLY the keys below:
#   an allowlist, so a property added later stays hidden until someone decides it is safe to show. Contact details
#   (email, phone, linkedin) and bookkeeping (owner_id, tenant_id, revision_id, content_hash, employer_source, ...)
#   are deliberately absent.
NEVER_RETURNED_PROPERTY_SUFFIXES = ('embedding', 'Embedding')
SHARED_VIEW_PROPERTY_ALLOWLIST = frozenset({
    # identity and text
    'node_id', 'name', 'title', 'type', 'description', 'text', 'bio', 'aliases', 'category', 'persona',
    # career
    'role', 'location', 'institution', 'skills',
    # dates
    'year', 'startYear', 'endYear', 'endDate', 'isPresent', 'displayDate', 'published_date', 'published_at',
    'aired_date', 'startTime', 'endTime', 'last_synced_at',
    # links and media
    'url', 'link', 'links', 'link_titles', 'base_url', 'image_urls',
    # episodes and documents
    'number', 'filename', 'mime_type', 'page_count', 'page', 'page_start', 'level', 'section_path',
})

# Cap on node ids per Bento /nodes_in_tenant request (gateway owner share checks, S2-43).
# Matches MAX_NODES_PER_CHECK in cortex-gateway/utils/share_authz.js.
NODES_IN_TENANT_MAX_IDS = 200
# Unified shares phase 1 (2026-10-29, security/unified-shares-design-2026-10-29.md §3): a shared root grants
# everything under it through these edges (Permify parent tuples are written for exactly these at ingestion),
# up to the Permify lookup depth.
SHARE_INHERITANCE_MAX_DEPTH = 5
# Permify subject prefix for a share link principal (gateway-assigned x-user-id = "share_link:<link_id>").
SHARE_LINK_SUBJECT_PREFIX = "share_link:"
# Labels a share-link viewer (guest) never receives, whatever the link's roots or Permify say: owner notes (decision D-21,
# security/guest-access-design-2026-12-01.md §2.4). Permify already marks the notes is_private; this makes the rule hold
# for any future link root. Applied in ExpertTools._get_security_clause, so details, expand and guest search all obey it.
GUEST_EXCLUDED_LABELS = ['PreparatoryNote', 'SourceSnapshot']   # SourceSnapshot: internal version record, not content (2026-12-01)
# The label a node shows in a shared view: the first non-empty of these fields (a ReferenceLink has text/url, a Section
# has title; found in the guest test of a node link, 2026-12-01: references showed with no label).
DISPLAY_NAME_FIELDS = ['name', 'title', 'text', 'url']
# Hard caps for share-link graph reads (guest-access design 2026-12-01 §4); the gateway's config/share_links.json asks
# for at most these, Bento clamps to them whatever it is asked.
LINK_PROFILE_MAX_NODES = 300
LINK_EXPAND_MAX_NODES = 30
LINK_MEMBERS_MAX = 50

# ── Founder's career graph → PUBLIC (S2-44, visibility-tiers-design-2026-10-23.md §4) ─────────────────
# Relationships from the founder's Person node that define the career graph.
CAREER_PUBLIC_FROM_PERSON_RELATIONSHIPS = [
    'HELD_ROLE', 'WORKED_AT', 'CONTRIBUTED_TO', 'PARTICIPATED_IN', 'CREATED', 'CURRENTLY_BUILDING', 'LED',
    'FEATURE_GUEST', 'HAS_SKILL', 'GRADUATED_FROM', 'STUDIED_AT', 'CERTIFIED_BY', 'AUTHORED', 'CO_AUTHORED',
    'HAS_PORTFOLIO',
]
# One further hop from those career nodes (section Category → items, Company ↔ Project, reference links).
CAREER_PUBLIC_DETAIL_RELATIONSHIPS = ['CONTAINS', 'AT', 'HAS_REFERENCE', 'AWARDED_FOR']

# Career map dates and employer (S2-94, documents/architecture/career-map-chronology-design-2026-11-19.md).
# A career item's dates live on the Person → item relationship (`start` / `end` / `date`, e.g. "06/2021", "Present").
CAREER_SPAN_RELATIONSHIPS = ['CURRENTLY_BUILDING', 'HELD_ROLE', 'PARTICIPATED_IN', 'AUTHORED', 'CO_AUTHORED',
                             'CERTIFIED_BY', 'STUDIED_AT', 'GRADUATED_FROM', 'CONTRIBUTED_TO', 'FEATURE_GUEST',
                             'BUILT_DURING', 'LED']
# Where an item was done: (employer)-[:CONTAINS]->(item) or (item)-[:AT]->(employer).
EMPLOYER_LABEL = 'Company'
EMPLOYER_CONTAINS_RELATIONSHIP = 'CONTAINS'
EMPLOYER_AT_RELATIONSHIP = 'AT'
# Curated employer (S2-94): a PROPERTY on the item holding the employer's node_id, not an edge. Bridge search
# (connect_knowledge_on_demand) walks every relationship type, so an employer edge made each employer a hub that
# "connected" everything done there (found in the 2026-11-19 gate: 14 → 41 bridge connections).
EMPLOYER_PROPERTY = 'employer_node_id'
# Never moved, whatever links them: private notes, ingested content, podcast content, other people.
CAREER_PUBLIC_EXCLUDED_LABELS = [
    'Person', 'PreparatoryNote', 'Chunk', 'Episode', 'Podcast', 'Source', 'WebsiteSource', 'DocumentSource',
    'PageMetadata', 'ExternalSilo', 'Technology', 'Tool', 'Concept', 'Topic', 'Institution',
]
# Labels seed scripts may stamp as SYSTEM (curated built-in vocabulary, Invariant 9). Never customer data.
SEED_BUILTIN_VOCABULARY_LABELS = ['Technology', 'Tool', 'Concept', 'Topic', 'Institution', 'Year']
# Tiers visible to every caller (visibility rule, S2-44): built-in vocabulary and public content. Not shareable.
VISIBLE_TO_EVERYONE_TENANTS = ['SYSTEM', 'PUBLIC']

# ── Phase B M5: document query (phase-b-m5-document-query-design-2026-10-21.md §1.3.2, §1.3.6) ──────
DOCUMENT_SEARCH_TOP_K = 8                 # evidence blocks returned per question
DOCUMENT_SEARCH_MAX_PER_SOURCE = 4        # at most this many blocks from one document
DOCUMENT_EVIDENCE_MAX_CHARS = 800         # block text sent to the LLM (citations carry the rest)
DOCUMENT_GRAPH_MAX_NODES = 40             # graph view cap for the document domain
DOCUMENT_GRAPH_MAX_ENTITIES = 10          # linked entities shown for a matched document
DOCUMENT_SEARCH_RRF_K = 60                # reciprocal-rank-fusion constant (same as the chunk tool)
DOCUMENT_BLOCK_VECTOR_INDEX = 'contentBlockIndex'
DOCUMENT_BLOCK_TEXT_INDEX = 'contentBlockTextIndex'
DOCUMENT_PDF_MIME_TYPES = ['application/pdf']
DOCUMENT_GRAPH_MAX_DOCS = 5               # documents matched per graph-view request
DOCUMENT_GRAPH_MAX_SECTIONS = 10          # matching sections shown per document

# ── Source visibility at ingestion (S2-44 phase 3 / M5 addendum M5-11, 2026-10-26) ─────────────────────
SOURCE_VISIBILITY_PRIVATE = 'private'            # owner + explicit shares only (default for new sources)
SOURCE_VISIBILITY_ORGANIZATION = 'organization'  # every member of the owning organization (Permify tenant_viewer)
SOURCE_VISIBILITY_PUBLIC = 'public'              # everyone (stored in the PUBLIC tier; platform owner only)
SOURCE_VISIBILITIES = [SOURCE_VISIBILITY_PRIVATE, SOURCE_VISIBILITY_ORGANIZATION, SOURCE_VISIBILITY_PUBLIC]
SOURCE_VISIBILITY_DEFAULT = SOURCE_VISIBILITY_PRIVATE
# IngestionEngine's default when a caller doesn't say (podcast/seed scripts): unchanged pre-M5 behaviour.
INGESTION_ENGINE_DEFAULT_VISIBILITY = SOURCE_VISIBILITY_ORGANIZATION
PUBLIC_TENANT_ID = 'PUBLIC'

# ── User types (2026-10-28; documents/security/user-roles-and-access-model.md §1) ────────────────────
# Assigned by the gateway only (x-user-type, GATEWAY_ASSIGNED_HEADERS, AP-23); mirrored in
# cortex-gateway/utils/identity.js USER_TYPES. Groups/workspaces will add fields, not new types here.
USER_TYPE_OWNER = 'owner'
USER_TYPE_ORG_ADMIN = 'org_admin'
USER_TYPE_ORG_MEMBER = 'org_member'
USER_TYPE_COLLABORATOR = 'collaborator'
USER_TYPE_GUEST = 'guest'
USER_TYPE_TRIAL = 'trial'
# Who may add sources (roles doc §3): organization people, never collaborators, guests or the trial key.
SOURCE_WRITER_USER_TYPES = [USER_TYPE_OWNER, USER_TYPE_ORG_ADMIN, USER_TYPE_ORG_MEMBER]
# Who may choose `organization` visibility for a new source (public stays platform-owner only).
ORGANIZATION_VISIBILITY_USER_TYPES = [USER_TYPE_OWNER, USER_TYPE_ORG_ADMIN]
# Words ignored when matching the document graph view's keyword (step 9 finding, 2026-10-27: the LLM passes
# phrases such as "Gradle build configuration"; matching the whole phrase found nothing). Filler words plus
# generic document words — a document is matched if ANY remaining word appears in its title, a current
# section title, or a linked entity name; no remaining word → the most recent documents.
DOCUMENT_GRAPH_IGNORED_WORDS = [
    'the', 'a', 'an', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'with', 'by', 'from', 'about', 'what', 'how',
    'does', 'do', 'is', 'are', 'say', 'says', 'said', 'show', 'shows', 'document', 'documents', 'pdf', 'report',
    'paper', 'deck', 'slides', 'slide', 'whitepaper', 'manual', 'page', 'pages', 'table', 'figure', 'section',
]
DOCUMENT_GRAPH_MIN_WORD_CHARS = 3
# Step 9 retrieval fixes (user-approved 2026-10-27):
DOCUMENT_EVIDENCE_MIN_CHARS = 30          # A: blocks shorter than this (code tokens, list items) are not evidence,
                                          #    unless they carry a figure description
DOCUMENT_VECTOR_MIN_SIMILARITY = 0.70     # C: relevance floor — a passage qualifies if it matched ALL the question's
                                          #    meaningful words, or its vector similarity is >= this. Calibrated 2026-10-27
                                          #    on 9 documents / 26 questions: relevant typed/scanned 0.75–0.90, unrelated
                                          #    0.58–0.70, handwritten 0.64–0.68 (below: tracked as S2-57). Same value as
                                          #    SEMANTIC_CANDIDATE_MIN_SIMILARITY. Evidence:
                                          #    documents/eval/document-relevance-floor-calibration-2026-10-27.md
