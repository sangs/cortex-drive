import os

from schema_guard import CORTEX_DRIVE_NODES, PROJECT_GRAPH_NODES, FEDERATED_KNOWLEDGE_LABELS, DOCUMENT_GRAPH_NODES, DOCUMENT_ENTITY_LABELS, SEED_BUILTIN_VOCABULARY_LABELS

# Node-metadata embedding eligibility (2026-09-04) — single source of truth for "which node
# types get a metadata_embedding" (schema_guard.EmbeddableNodeMixin) and "which types the
# :Embeddable label / nodeMetadataIndex cover". See
# documents/architecture/node-metadata-embedding-hybrid-retrieval-2026-09-04.md. Reuses the same
# content/structural split cortex-chat-ui/utils/graphConstants.ts already draws via
# isBentoEligible()/TAG_LEAF_TYPES/GRAPH_VISUAL_EXCLUDE — not a new taxonomy. Excludes Category
# (pure UI grouper), SourceSnapshot/__MetaContext__ (no name field), Chunk (already has its own,
# separate full-text embedding), PreparatoryNote (private authored notes, not a search target).
# ThoughtLeadership is embeddable in principle but has no Pydantic model in schema_guard.py's
# model_map to mix EmbeddableNodeMixin into — a pre-existing, separately-tracked Node Hydration
# Contract gap; scripts/backfill_node_embeddings.py still covers it since it reads live Neo4j
# properties directly, not through Pydantic.
EMBEDDABLE_LABELS = [
    'Technology', 'Concept', 'Company', 'Person', 'Institution', 'Skill', 'WebsiteSource',
    'ThoughtLeadership',
    # GenericProjectNode-backed labels (schema_guard.validate_upsert's model_map)
    'Project', 'Role', 'Startup', 'Hackathon', 'Certification', 'Publication',
    'OpenSource', 'SocialLearning',
]

# ExpertTools._semantic_candidate_search() tuning (2026-09-08, Phase 1 of
# node-metadata-embedding-hybrid-retrieval-2026-09-04.md). Kill switch first: disabled by
# default, mirroring intent_classifier.js's ENABLE_LLM_CLASSIFICATION pattern — this changes
# live retrieval behavior and must be instantly disable-able without a redeploy, not something
# that ships always-on. When false, _semantic_candidate_search short-circuits to an empty
# result; every caller degrades to exactly today's behavior with zero code-path difference.
ENABLE_SEMANTIC_CANDIDATE_SEARCH = os.environ.get("ENABLE_SEMANTIC_CANDIDATE_SEARCH", "false").lower() == "true"

# How many raw nearest-neighbor candidates to over-fetch from nodeMetadataIndex per requested
# top_k, before the security post-filter drops any the caller isn't authorized to see. A fixed
# constant today — see the design doc's Phase 1 "named, tracked scale risk" note: at much larger
# multi-tenant scale a fixed multiplier can under-serve a small tenant if large tenants dominate
# the global index's nearest-neighbor space; revisit before that scale is reached, not now.
SEMANTIC_OVERFETCH_MULTIPLIER = int(os.environ.get("SEMANTIC_OVERFETCH_MULTIPLIER", "5"))

# Hard similarity floor below which a semantic candidate is treated as noise, not surfaced at
# all. NOT copied from intent_classifier.js's EMBEDDING_CONFIDENCE_THRESHOLD (0.75) — tried that
# first, found live (2026-09-08) that it excludes the "Governance" node (0.7492) for the query
# "AI ethics and governance work", the exact motivating example for this feature. Domain-centroid
# similarity (Phase S: query vs. an averaged centroid of many prototypes) and single-node
# similarity (query vs. one short metadata string) are different score distributions even on the
# same model — copying the threshold across was the wrong assumption. 0.70 is set from one real
# calibration point (0.7492 true positive, 0.7067 a second plausibly-relevant node, 0.6942 and
# below a gradually-decaying tail of weaker matches) — a single data point, not a robust
# calibration; revisit with more query/target pairs before relying on this heavily.
SEMANTIC_CANDIDATE_MIN_SIMILARITY = float(os.environ.get("SEMANTIC_CANDIDATE_MIN_SIMILARITY", "0.70"))

# connect_knowledge_on_demand bridge result limits. Env-var configurable so an operator can
# tune the breadth/cost tradeoff per deployment without a code change; BRIDGE_MAX_LIMIT bounds
# how much of the authorized subgraph a single request can force Dijkstra to explore/return,
# regardless of what a caller requests.
BRIDGE_DEFAULT_LIMIT = int(os.environ.get("BRIDGE_DEFAULT_LIMIT", "10"))
BRIDGE_MAX_LIMIT = int(os.environ.get("BRIDGE_MAX_LIMIT", "25"))

# Target labels connect_knowledge_on_demand uses when target_domain is "all"
# (get_authorized_labels("all") returns None). Same contents as the list that used to be inline
# in expert_tools.py; kept explicit rather than derived from the union of every manifest, which
# would add labels such as Year/Task/Milestone and change bridge results.
BRIDGE_ALL_DOMAINS_TARGET_LABELS = [
    "Project", "Role", "Company", "Hackathon", "ThoughtLeadership",
    "Publication", "Episode", "Topic", "Podcast", "Certification",
    "Institution", "Category", "Technology", "Concept",
]

# Bridge target domains (bridge-discovery-and-bento-panel-design-2026-11-03.md §1).
# "auto" = every bridge-target domain the source node does not belong to.
BRIDGE_AUTO_DOMAINS = "auto"
# "Show more" raises the limit by this step, never past BRIDGE_MAX_LIMIT.
BRIDGE_SHOW_MORE_STEP = int(os.environ.get("BRIDGE_SHOW_MORE_STEP", "10"))
# How many bridges bridge_summary spells out.
BRIDGE_SUMMARY_MAX_CLAUSES = 5

def get_bridge_limit(requested: int = None) -> int:
    """Clamp a requested connect_knowledge_on_demand `limit` to [1, BRIDGE_MAX_LIMIT],
    falling back to BRIDGE_DEFAULT_LIMIT when not specified."""
    value = requested if requested else BRIDGE_DEFAULT_LIMIT
    return max(1, min(value, BRIDGE_MAX_LIMIT))

# search_enterprise_graph's per-anchor neighbor cap (2026-08-27, revised same day). Bounds how
# much of each matched node's 1-hop neighborhood the initial query returns — the frontend's
# click-to-expand UI (expandedNodes/expansionCache in dashboard/page.tsx) is the intended path
# for going deeper, not an unbounded first response. Originally applied unconditionally to every
# search_enterprise_graph call; found live to silently drop Q2's established baseline from
# 50 nodes/88 links to 26/25 (career-map neighbor sets exceeding 20 per anchor). Split into the
# same DEFAULT/SCOPED two-tier pattern as SEARCH_EXPANSION_LIMIT_* below so Q1/Q2/Q3 (which never
# set scoped_expansion) keep their exact historical Cypher parameter value and result, and only
# bridge/cross_domain queries opt into the tight "core + immediate connections" cap.
SEARCH_NEIGHBOR_LIMIT_DEFAULT = int(os.environ.get("SEARCH_NEIGHBOR_LIMIT_DEFAULT", "10000"))
SEARCH_NEIGHBOR_LIMIT_SCOPED = int(os.environ.get("SEARCH_NEIGHBOR_LIMIT_SCOPED", "20"))

# search_enterprise_graph's taxonomy-expansion anchor-fan-out cap (2026-08-27). The Cypher
# fragment always applies `[0..$expansion_limit]` to the expanded-node id list it collects — the
# SAME query text runs for every caller, only this parameter's value differs. DEFAULT is a
# practical no-op (larger than this graph's realistic per-query fan-out) so Q1/Q2/Q3's existing
# call site — which never sets scoped_expansion — gets byte-for-byte the same behavior as before
# this fix. SCOPED is the tight cap the gateway opts into deterministically (never LLM-chosen,
# AP-20 pattern) only for bridge/cross_domain entity queries, where an unbounded 0..2 hop walk
# from a broadly-matching anchor was found live to pull in ~200 nodes for one question.
# See documents/architecture/search-enterprise-graph-expansion-cap-2026-08-27.md.
SEARCH_EXPANSION_LIMIT_DEFAULT = int(os.environ.get("SEARCH_EXPANSION_LIMIT_DEFAULT", "10000"))
SEARCH_EXPANSION_LIMIT_SCOPED = int(os.environ.get("SEARCH_EXPANSION_LIMIT_SCOPED", "20"))

# search_enterprise_graph Phase 3 semantic widening (2026-09-09, node-metadata-embedding-hybrid-
# retrieval-2026-09-04.md §2.7). Dedicated flag, deliberately separate from
# ENABLE_SEMANTIC_CANDIDATE_SEARCH above — this tool carries the majority of production traffic
# (Q1/Q2/Q4, often Q3), so its blast radius is far larger than connect_knowledge_on_demand's;
# operators need to be able to roll this back independently without also disabling Phase 2's
# already-verified bridge widening. Default off — flag-off must stay byte-identical to
# pre-Phase-3 behavior.
ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH = os.environ.get("ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH", "false").lower() == "true"

# Cheap count()-only pre-check threshold: semantic widening only fires when the primary keyword
# match already found fewer than this many nodes — avoids paying the embedding-API round-trip
# (~50-150ms) on every call of the highest-traffic tool when keyword matching already succeeded.
# NOT calibrated against live data yet (see §2.7/§9 of the design doc) — this is a reasoned
# starting point (mirrors the "a few weak hits" scenario named as the more common failure mode
# in expert_tools.py's Chunk-only-fallback comment), not a verified number. Revisit once real
# query volume is available, the same discipline SEMANTIC_CANDIDATE_MIN_SIMILARITY's own comment
# documents for its single-data-point calibration.
SEARCH_SEMANTIC_TRIGGER_MAX_COUNT = int(os.environ.get("SEARCH_SEMANTIC_TRIGGER_MAX_COUNT", "3"))

# Multiplier applied to a Dijkstra hop's weight in connect_knowledge_on_demand when the
# destination node's name literally matches a keyword extracted from the caller's query_context
# (2026-07-23 query-aware ranking). <1.0 makes query-relevant nodes cheaper to traverse, without
# making the hub-degree penalty (base weight) disappear entirely.
BRIDGE_RELEVANCE_DISCOUNT = float(os.environ.get("BRIDGE_RELEVANCE_DISCOUNT", "0.4"))

# Minimum graph degree a node must have to be eligible as a connect_knowledge_on_demand
# candidate *target* (2026-08-28). Root-caused live: all 13 :Skill nodes in this graph have
# degree=1 (resume-seeded, one HAS_SKILL edge each) and Skill is part of the "professional"
# domain's node_set (PROJECT_GRAPH_NODES) — so every one of them is a maximally cheap Dijkstra
# target (weight = 1 + ln(2)) that can crowd a legitimate, more-distant target (e.g.
# "Cortex-Drive") out of the top-N ranking. This is a different failure mode from
# BRIDGE_RELEVANCE_DISCOUNT (§8b of bridge-discovery-shortest-path-redesign-2026-07-23.md):
# that mechanism rewards relevant nodes, this one excludes structurally-uninformative ones,
# regardless of relevance. Deliberately NOT embedding/semantic similarity — that approach was
# already considered and rejected for this tool (breaks Invariant 11 groundability, see the
# same redesign doc §8b). Default 2 clears every observed degree-1 Skill node while preserving
# degree>=3 legitimate bridge participants (e.g. "Governance"/"Explainability", degree 3).
# Does not apply to a node matching an explicit target_node_name hint — that guarantee of
# inclusion (§8a) must survive regardless of degree.
BRIDGE_MIN_CANDIDATE_DEGREE = int(os.environ.get("BRIDGE_MIN_CANDIDATE_DEGREE", "2"))

# Degree above which a node on a connect_knowledge_on_demand path is treated as a generic hub
# rather than a topical signal, when deciding whether a path is keyword-"confirmed" vs.
# "structural" (2026-09-11). Found live: a query naming a specific person ("Sangeetha's AI
# governance work...") extracts that person's own name as a relevance keyword; since that person
# is the graph's central hub — nearly every path to nearly every project passes through them —
# their name matches on virtually any path regardless of the path's real topic (confirmed live: a
# JPMorgan Chase cloud-migration project with zero relation to governance/explainability/zero-trust
# got tagged "confirmed" this way). Generic, degree-based, identity-agnostic by design (Invariant
# 1) — works for any hub node, any name, without hardcoding who today's hub happens to be. Same
# underlying principle as CONTEXT_HUB_DEGREE_THRESHOLD (infer_context_on_demand's landmark/
# specific framing) and the log-degree Dijkstra edge penalty below — kept as its own constant
# rather than reusing either, since this governs a different decision (keyword-confirmation
# eligibility, not narrative framing or path cost) that may need independent tuning. Remains
# useful even after a future question-decomposition/embedding-similarity fix for target relevance
# (tracked separately) — this specifically guards path-traversal confirmation for node types with
# no metadata_embedding (Category, PreparatoryNote, etc.), and doubles as a tie-breaker signal
# alongside any future similarity score, matching how degree already serves as a secondary
# ranking key elsewhere (see the neighbor-ranking ORDER BY in get_cluster_context).
BRIDGE_HUB_DEGREE_THRESHOLD = int(os.environ.get("BRIDGE_HUB_DEGREE_THRESHOLD", "25"))

# ── Bridges v2: bounded search (cross-domain discovery design 2026-11-09 §4.3, Phase 1b) ─────────────
# The search walks out from the clicked node one hop at a time inside Neo4j (never loading the whole
# graph). Every reached node passes the caller's security clause (security on every hop). Degrees are
# *structural visible* degrees: links that are not a similarity type (schema_guard.SIMILARITY_RELATIONSHIPS)
# to neighbours the caller can see, counted only up to BRIDGE_HUB_DEGREE_THRESHOLD + 1 (cheap at any size).
# A hub (above the threshold) and SYSTEM/PUBLIC vocabulary may end a path but are never walked through.
BRIDGE_MAX_HOPS = int(os.environ.get("BRIDGE_MAX_HOPS", "3"))
# One extra hop only when fewer than the requested number of bridges were found and time is left.
BRIDGE_DEEPENING_MAX_HOPS = int(os.environ.get("BRIDGE_DEEPENING_MAX_HOPS", "4"))
# Total time budget for one bridge search; a search that stops on the budget is labelled partial.
BRIDGE_TIME_BUDGET_MS = int(os.environ.get("BRIDGE_TIME_BUDGET_MS", "1500"))
# Bounds per hop: nodes expanded per hop, and neighbours read per expanded node.
BRIDGE_FRONTIER_MAX = int(os.environ.get("BRIDGE_FRONTIER_MAX", "300"))
BRIDGE_NEIGHBOURS_PER_NODE_MAX = int(os.environ.get("BRIDGE_NEIGHBOURS_PER_NODE_MAX", "60"))
# Ranking: score = endpoint specificity × mean connector specificity × decay^(hops-1) × similarity penalty,
# specificity = 1 / log(2 + structural visible degree). A path may use at most one similarity link.
BRIDGE_LENGTH_DECAY = float(os.environ.get("BRIDGE_LENGTH_DECAY", "0.8"))
BRIDGE_SIMILARITY_PENALTY = float(os.environ.get("BRIDGE_SIMILARITY_PENALTY", "0.5"))
BRIDGE_MAX_SIMILARITY_LINKS_PER_PATH = 1
# A path through a hub connector says little ("both link to the founder"): allowed as the last connector, ranked
# well below paths through specific connectors (P4).
BRIDGE_HUB_CONNECTOR_PENALTY = float(os.environ.get("BRIDGE_HUB_CONNECTOR_PENALTY", "0.25"))
# Structural groupers (portfolio sections such as "Open Source & Independent Ventures"): two items in the same
# section are not related by that fact, so a grouper may end a bridge but never connect one (user decision
# 2026-11-10: Cortex-Drive → section → sibling project → LangGraph read as "Cortex-Drive uses LangGraph").
BRIDGE_NON_CONNECTOR_LABELS = ["Category"]
# Pair search (design 2026-11-09 §4.2 step 3 / §4.3 "explain this specific pair"): a bounded path between two KNOWN
# nodes. Shared vocabulary may sit in the middle here (both ends are known, so no node's links are scanned blindly);
# hubs, portfolio sections and more than one similarity link may not.
BRIDGE_PAIR_MAX_HOPS = int(os.environ.get("BRIDGE_PAIR_MAX_HOPS", "4"))
BRIDGE_PAIR_MAX_PAIRS = int(os.environ.get("BRIDGE_PAIR_MAX_PAIRS", "9"))
# Shortest candidate paths per pair; the first without a hub or section in the middle is kept.
BRIDGE_PAIR_CANDIDATES = int(os.environ.get("BRIDGE_PAIR_CANDIDATES", "5"))
# Rounds of "exclude the hubs found, search again" per pair search.
BRIDGE_PAIR_ROUNDS = int(os.environ.get("BRIDGE_PAIR_ROUNDS", "3"))
# Bridge plan (bridge-pipeline-without-model-design-2026-11-13.md §4.3): the gateway picks a bridge question's sources
# in code. Mirrored in cortex-gateway/config/bridge_plan.json (tests/mcp_server/test_domain_registry_contract.py).
BRIDGE_PLAN_MAX_SOURCES = 6            # searches run for one question; more candidates are ranked and the rest noted
BRIDGE_PLAN_SOURCE_DEADLINE_MS = 20000 # one slow source must not hold the answer
BRIDGE_PLAN_CLARIFY_MAX_OPTIONS = 5    # items offered by "Which item should the connection start from?"
BRIDGE_PLAN_WORK_ITEMS_MAX = 500      # a person's own items read for "her thought leadership" (person_work_items)
# A person's role on an item they are directly linked to (held-out round 1, G6; owner decision 2026-11-16): the host
# owns the podcast; a guest is the episode's subject-matter expert. Any other direct work link is ownership.
# A possessive ("Ryan Blue's episode") covers every role; the role is reported, it does not filter.
PERSON_WORK_ROLE_OWNER = "owner"
PERSON_WORK_ROLE_EXPERT = "subject_matter_expert"
PERSON_WORK_ROLES = {"HOSTS": PERSON_WORK_ROLE_OWNER, "GUEST_ON": PERSON_WORK_ROLE_EXPERT}

# Minimum number of DISTINCT query keywords a connect_knowledge_on_demand path must match to be
# tiered "confirmed" rather than "structural" (2026-09-11). Found live, same investigation as
# BRIDGE_HUB_DEGREE_THRESHOLD above: a single generic technical word (e.g. "architecture") shared
# between the query and an unrelated node's description was enough to confirm a path on its own —
# in a tech-heavy graph, common nouns like this coincidentally appear across many project
# descriptions regardless of true topical relevance. Requiring multiple distinct matches is
# generic (no word-specific blocklist to maintain, unlike extending _BRIDGE_QUERY_STOPWORDS) and
# targets the actual problem: a genuinely relevant node should usually share more than one query
# concept, not just one throwaway noun. A known, real limitation of literal keyword matching that
# this doesn't fully solve — see the tracked question-decomposition/embedding-similarity fix for
# the more durable approach.
BRIDGE_RELEVANCE_MIN_KEYWORD_MATCHES = int(os.environ.get("BRIDGE_RELEVANCE_MIN_KEYWORD_MATCHES", "2"))

# infer_context_on_demand structural-fact caps (2026-08-03). Env-var configurable for the same
# reason as BRIDGE_DEFAULT_LIMIT/BRIDGE_MAX_LIMIT — bounds how much of a node's neighborhood a
# single request can return, regardless of the node's actual degree.
CONTEXT_PER_RELATION_CAP = int(os.environ.get("CONTEXT_PER_RELATION_CAP", "4"))
CONTEXT_RELATION_GROUP_CAP = int(os.environ.get("CONTEXT_RELATION_GROUP_CAP", "5"))
# A node at or above this degree is framed as a "landmark" (its centrality IS the story) rather
# than having its neighbors enumerated as if that were exhaustive.
CONTEXT_HUB_DEGREE_THRESHOLD = int(os.environ.get("CONTEXT_HUB_DEGREE_THRESHOLD", "25"))

def get_context_caps(per_relation: int = None, relation_group: int = None) -> tuple:
    """Clamp caller-supplied infer_context_on_demand caps to sane bounds, mirroring
    get_bridge_limit(). Falls back to the CONTEXT_* defaults when not specified."""
    per = per_relation if per_relation else CONTEXT_PER_RELATION_CAP
    group = relation_group if relation_group else CONTEXT_RELATION_GROUP_CAP
    return max(1, min(per, 10)), max(1, min(group, 15))

# Bento panel "in this view" summary (bridge-discovery-and-bento-panel-design-2026-11-03.md §3.2 A, §3.3).
# The browser sends the node_ids on screen; the server keeps only ids that pass the security clause
# and caps the list. Every other cap bounds the work for a high-degree node.
CONTEXT_VISIBLE_IDS_MAX = int(os.environ.get("CONTEXT_VISIBLE_IDS_MAX", "300"))
CONTEXT_SUMMARY_MAX_TYPES = 4          # neighbour types named in the "connects to" sentence
CONTEXT_SUMMARY_MAX_SHARED_NAMES = 3   # shared-neighbour names quoted per on-screen node
CONTEXT_SUMMARY_MAX_PEERS = 2          # on-screen nodes given a "Shares N connections with" sentence
CONTEXT_SUMMARY_MIN_GROUP = 2          # "One of N <type>s in this view" needs N >= this
CONTEXT_SUMMARY_MIN_SHARED = 1         # "Shares N connections with" needs N >= this counted (non-weak) neighbours
# Shared neighbours that say nothing about what two nodes have in common (section headers every item
# is filed under). They, and hubs (CONTEXT_HUB_DEGREE_THRESHOLD), are not counted (design §3.3b).
CONTEXT_SUMMARY_WEAK_LABELS = ["Category"]
CONTEXT_SUMMARY_DATE_SCAN_MAX = 2000   # dated neighbours read for the time span
CONTEXT_SUMMARY_PAIR_SCAN_MAX = 5000   # (on-screen node, shared neighbour) pairs read
# Labels that mark a capability, not a node type; never used as a node's type in the summary.
NON_TYPE_LABELS = ["Embeddable"]

# Centralized Label Registry
DISCOVERY_LABELS = [
    "Project", "Role", "Company", "Person", "Hackathon", "ThoughtLeadership", 
    "Publication", "Institution", "Podcast", "Episode", "Topic", "Certification", 
    "Category", "Technology", "Concept", "Degree", "ProfessionalEducation", "Skill"
]

BRIDGE_LABELS = ["ReferenceLink", "Chunk", "Source", "PreparatoryNote", "__MetaContext__"]

VISUAL_DENY_LIST = BRIDGE_LABELS

# Phase B M5 (documents): the `document` domain is offered only when this flag is on (gateway +
# MCP). Off (default) = production behaviour identical to before M5 (decision M5-10, S2-19).
ENABLE_DOCUMENT_DOMAIN = os.environ.get("ENABLE_DOCUMENT_DOMAIN", "false").lower() == "true"

def get_discovery_label_string() -> str:
    """Returns a Cypher-compatible label string like 'Project|Role|Company'."""
    return "|".join(DISCOVERY_LABELS)

def get_bridge_label_string() -> str:
    """Returns a Cypher-compatible label string for bridge nodes."""
    return "|".join(BRIDGE_LABELS)

def get_visual_deny_list(domain: str = None) -> list:
    """Labels excluded from the visual graph: the global bridge labels, plus the domain's own
    `visual_deny_labels` (M5-8: ContentBlock is hidden for `document` only — its text goes to the chat
    with citations)."""
    manifest = DOMAIN_MANIFESTS.get(canonical_domain(domain) or "") if domain else None
    return VISUAL_DENY_LIST + (manifest.get("visual_deny_labels", []) if manifest else [])


def _in_universal_discovery(manifest: dict) -> bool:
    """M5-6: a manifest can opt out of the domain="all" unions (universal discovery, Flow 4)."""
    return manifest.get("universal_discovery", True)

# Authoritative Domain Manifests (The Single Source of Experience Truth)
DOMAIN_MANIFESTS = {
    "professional": {
        "persona": "professional",
        # Domain id `professional` is authoritative; `career` is its alias, and the value the gateway sends to the browser
        # (domain-id-aliases-design-2026-11-16.md). Resolve names with canonical_domain() / external_signal().
        "aliases": ["career"],
        "external_signal": "career",
        "ui_hints": {
            "impact_label": "Professional Impact",
            "tech_label": "Core Stack",
            "timeline_label": "Tenure Window",
            "narrative_label": "The \"Why\" (Professional Narrative)",
            "trace_label": "Governance Trace",
            "trace_sub_label": "Vetted Architecture",
            "placeholder": "Synthesizing professional impact metrics for this initiative..."
        },
        # Federated silo labels are legal schema but not career content (D-19, AP-7): only the `federated` domain searches them.
        "node_set": [l for l in PROJECT_GRAPH_NODES if l not in FEDERATED_KNOWLEDGE_LABELS] + ["Publication", "ThoughtLeadership", "Certification"],
        "anchor_labels": ["Project", "Company", "Skill", "Certification", "Industry", "ThoughtLeadership"],
        "backbone_labels": ["Person", "Category"],
        # Node types that qualify as cross-domain bridge SOURCES for this domain (added
        # 2026-09-14, see auth-derived-identity-and-bridge-source-config-design-2026-09-12.md
        # §4). Replaces a hardcoded "thought leadership" keyword search the LLM was
        # instructed (prompt-text only) to run before calling connect_knowledge_on_demand —
        # live-confirmed the LLM can skip that step and fabricate a source name instead.
        # enumerate_bridge_sources() matches on these labels directly, deterministically.
        "bridge_source_labels": ["ThoughtLeadership"],
        # Words a question uses for a kind of item, and the labels they mean (bridge plan design 2026-11-13 §4.1
        # rule 3c). Every label must be in this domain's node_set and in ROUTING_NAME_LABELS, so its items are in
        # the routing catalog. Mirrored in cortex-gateway/config/domain_manifests.json.
        "bridge_source_kinds": {
            "thought leadership": ["ThoughtLeadership"],
            "project": ["Project"],
            "certification": ["Certification"],
            "open source": ["OpenSource"],
            # Spoken or written thought leadership (held-out round 1, G4, 2026-11-16).
            "talk": ["ThoughtLeadership"],
            "keynote": ["ThoughtLeadership"],
            "presentation": ["ThoughtLeadership"],
            # Written thought leadership (the InfoQ item is ThoughtLeadership:Publication). "article" is shared with
            # website and document: the planner settles it from the question (bridge design §13.3), no list of
            # ambiguous words is kept.
            "article": ["ThoughtLeadership"],
            "publication": ["ThoughtLeadership"],
        },
        "bridge_target": True,
        "display_name": "Career",
        "realm": "INTERNAL"
    },
    "podcast": {
        "persona": "podcast",
        "ui_hints": {
            "impact_label": "Knowledge Takeaway",
            "tech_label": "Discussed Tech",
            "timeline_label": "Air Date",
            "narrative_label": "Episode Hook (Insight)",
            "trace_label": "Discovery Path",
            "trace_sub_label": "Knowledge Evolution",
            "placeholder": "Extracting key technical insights from this episode transcript..."
        },
        "node_set": CORTEX_DRIVE_NODES + ["Publication", "Community"],
        "anchor_labels": ["Episode", "Topic", "Concept", "Technology", "Publication", "Podcast"],
        "backbone_labels": ["Episode", "Topic", "Technology", "Publication", "Concept", "Category", "Podcast", "Source"],
        "bridge_source_kinds": {"episode": ["Episode"], "podcast": ["Podcast"]},
        "bridge_target": True,
        "display_name": "Podcast",
        "realm": "INTERNAL"
    },
    "structural": {
        "persona": "structural",
        "ui_hints": {
            "impact_label": "Ontology",
            "tech_label": "Node Type",
            "timeline_label": "Lifespan",
            "narrative_label": "Foundation",
            "trace_label": "System Link",
            "trace_sub_label": "Graph Anchor",
            "placeholder": "Accessing structural landmarks in the public realm..."
        },
        "node_set": ["Category", "Technology", "Company", "Institution", "Skill", "Degree", "ProfessionalEducation", "Year", "Community", "ThoughtLeadership", "Podcast", "Episode"],
        "anchor_labels": ["Category", "Technology", "Skill", "Institution", "ThoughtLeadership", "Podcast", "Episode"],
        "realm": "PUBLIC" # Structural landmarks are always discoverable context
    },
    "website": {
        "persona": "website",
        "ui_hints": {
            "impact_label": "Page Summary",
            "tech_label": "Referenced Tech",
            "timeline_label": "Last Synced",
            "narrative_label": "Extracted Description",
            "trace_label": "Cross-Domain Bridge",
            "trace_sub_label": "Shared Entity",
            "placeholder": "Fetching registered web source metadata..."
        },
        # See documents/architecture/website-domain-cross-domain-routing-design-2026-08-24.md
        "node_set": ["WebsiteSource", "SourceSnapshot"],
        "anchor_labels": ["WebsiteSource"],
        "backbone_labels": ["WebsiteSource"],
        "bridge_source_kinds": {"page": ["WebsiteSource"], "website": ["WebsiteSource"], "article": ["WebsiteSource"]},
        "bridge_target": True,
        "display_name": "Websites",
        "realm": "INTERNAL"
    },
    "federated": {
        "persona": "federated",
        "ui_hints": {
            "impact_label": "Silo Strategy",
            "tech_label": "Integration Stack",
            "timeline_label": "Sync Window",
            "narrative_label": "Federated Metadata (Iceberg)",
            "trace_label": "External Bridge",
            "trace_sub_label": "Stitched Landmark",
            "placeholder": "Fetching federated metadata from external silo. This may involve cross-realm MCP discovery..."
        },
        "node_set": FEDERATED_KNOWLEDGE_LABELS + ["Publication", "Source"],
        "anchor_labels": ["ExternalSilo", "DataLake", "TableMetadata", "Publication"],
        "realm": "INTERNAL"
    },
    # Phase B M5: documents (design: phase-b-m5-document-query-design-2026-10-21.md §1.3.1).
    # No shared entity labels in node_set (§1.3.5); not part of universal discovery (M5-6); only
    # reachable when ENABLE_DOCUMENT_DOMAIN is on.
    "document": {
        "persona": "document",
        "ui_hints": {
            "impact_label": "Document Summary",
            "tech_label": "Referenced Tech",
            "timeline_label": "Last Synced",
            "narrative_label": "Cited Passage",
            "trace_label": "Source Document",
            "trace_sub_label": "Page Citation",
            "placeholder": "Searching the document's passages..."
        },
        "node_set": list(DOCUMENT_GRAPH_NODES),
        "anchor_labels": ["DocumentSource", "Section"],
        "backbone_labels": ["DocumentSource"],
        "bridge_source_kinds": {"document": ["DocumentSource"], "paper": ["DocumentSource"], "article": ["DocumentSource"]},
        "visual_deny_labels": ["ContentBlock"],
        "universal_discovery": False,
        "bridge_target": True,
        "display_name": "Documents",
        "realm": "INTERNAL"
    }
}

# Explicitly Private Labels (Overrides)
PRIVATE_LABELS = ["Note", "PreparatoryNote", "PrivateDraft", "Salary", "InternalReview", "ShadowState", "AccessRequest"]


def get_backbone_labels(domain: str = "all") -> list:
    """Return the labels considered 'Backbone' (landmarks) for the given domain."""
    if domain.lower() == "all":
        backbone = set()
        for manifest in DOMAIN_MANIFESTS.values():
            if _in_universal_discovery(manifest):
                backbone.update(manifest.get("backbone_labels", []))
        return list(backbone)
    manifest = DOMAIN_MANIFESTS.get(canonical_domain(domain) or "")
    return manifest.get("backbone_labels", []) if manifest else []

def get_authorized_labels(domain: str) -> list:
    """Return the list of labels authorized for the given domain context."""
    if domain.lower() == "all":
        return None
    manifest = DOMAIN_MANIFESTS.get(canonical_domain(domain) or "")
    return manifest["node_set"] if manifest else []

def get_anchor_labels(domain: str) -> list:
    """Return the list of labels used as discovery anchors for the given domain."""
    if domain.lower() == "all":
        # Combine all anchors for universal discovery
        anchors = set()
        for manifest in DOMAIN_MANIFESTS.values():
            if _in_universal_discovery(manifest):
                anchors.update(manifest.get("anchor_labels", []))
        return list(anchors)
    manifest = DOMAIN_MANIFESTS.get(canonical_domain(domain) or "")
    return manifest.get("anchor_labels", []) if manifest else []

def get_manifest_for_label(label: str) -> dict:
    """Find the manifest governing a specific node label."""
    for manifest in DOMAIN_MANIFESTS.values():
        if label in manifest["node_set"]:
            return manifest
    return DOMAIN_MANIFESTS["professional"] # Default fallback

def get_realm_for_label(label: str) -> str:
    """Return the discovery realm governing a specific node label."""
    if label in PRIVATE_LABELS:
        return "PRIVATE"
    
    manifest = get_manifest_for_label(label)
    return manifest.get("realm", "INTERNAL")


# ── Shared-entity isolation by provenance (M5-4, design §1.3.5; Invariant 7, S2-16 class) ──────────────
# Labels any content domain may create (a Technology from a PDF, a Person from a podcast). In a
# single-domain search such a node qualifies for domain D only if it is SYSTEM/PUBLIC or linked to a node
# whose label is EXCLUSIVE to D.
SHARED_ENTITY_LABELS = list(DOCUMENT_ENTITY_LABELS)
# The content domains whose node sets are compared to find each one's exclusive labels. "structural" and
# "federated" are views over other domains' labels, not content domains, so they're left out.
CONTENT_DOMAINS = ["professional", "podcast", "website", "document"]
# Routing v2 coverage check (cross-domain design 2026-11-09 §4.1 rule 3): shared vocabulary labels whose name, when a
# content node links to one, counts as that content covering the topic.
COVERAGE_TOPIC_LABELS = ["Technology", "Concept", "Topic"]
# Terms checked per routing coverage request (a question rarely names more than a few topics).
DOMAIN_COVERAGE_MAX_TERMS = 5
# §4.5 open-discovery overview (design 2026-11-09): what the asker can see — recently added sources, newest episodes,
# items and top topics per domain. Structural labels are not "items".
OVERVIEW_RECENT_MAX = 5
OVERVIEW_TOPICS_PER_DOMAIN = 5
OVERVIEW_NON_ITEM_LABELS = ["Chunk", "Source", "SourceSnapshot", "ContentBlock", "Section", "PreparatoryNote", "Category",
                            "Year", "Tool"]
# Never evidence of a domain: built-in vocabulary and the section headers (SYSTEM/PUBLIC landmarks).
_NOT_PROVENANCE_LABELS = set(SEED_BUILTIN_VOCABULARY_LABELS) | {"Category"}


# Routing name catalog (S2-60): the labels whose `name` routes a question to a domain by naming it (the
# gateway classifier's Phase E). Not get_exclusive_labels(): that returns nothing for career and includes
# passage-level labels (Chunk, Section, ContentBlock) nobody names. Shared labels (Concept, Technology,
# Topic, …) are excluded — they appear in several domains. Keys are domain ids; the catalog writes each entry's domain
# as external_signal(id), the name the gateway routes with.
ROUTING_NAME_LABELS = {
    "professional": ["Company", "Role", "Project", "Startup", "Hackathon", "ThoughtLeadership",
               "Degree", "Institution", "Certification", "OpenSource", "Team"],
    "podcast": ["Episode", "Podcast"],
    "website": ["WebsiteSource"],
    "document": ["DocumentSource"],
}
# Named-person detection (gateway classifyNamedPerson): its own section, never a routing domain.
ROUTING_PERSON_LABELS = ["Person"]
# Sources whose titles get short names (S2-60 §9).
ROUTING_SOURCE_DOMAINS = ["website", "document"]
# Routing v2 topics (design 2026-11-09 §4.1 rule 1): shared vocabulary names the catalog offers as topics, kept only
# when linked to real content; aliases drop a trailing generic word ("Zero Trust Architecture" → "Zero Trust") or
# split a parenthesis ("RAG (Retrieval-Augmented Generation)" → "RAG", "Retrieval-Augmented Generation").
ROUTING_TOPIC_LABELS = ["Technology", "Concept", "Topic"]
TOPIC_ALIAS_GENERIC_SUFFIXES = ["architecture", "architectures", "mechanism", "framework", "frameworks"]
TOPIC_ALIAS_MIN_CHARS = 3
# Neo4j connections (cold-start fix, 2026-11-12): one driver per process, shared by every request (a new driver per tool
# call paid a TLS handshake each time). Pooled connections idle longer than this are checked before reuse (Aura closes
# idle connections). Services warm the driver before they start serving, for at most NEO4J_WARMUP_MAX_S.
# MCP tool thread pool (2026-11-12): tools wait on Neo4j/Permify, so more threads than CPUs; stays below the Neo4j
# driver's connection pool (100 by default).
MCP_TOOL_THREADS = int(os.environ.get("MCP_TOOL_THREADS", "32"))
# MCP stateless HTTP endpoint (2026-11-12): each tool call is one self-contained POST, so Cloud Run may route it to any
# instance. The SSE transport kept a session in one instance's memory and its POST /messages could land on another
# (404 "Could not find session", 60 s gateway hang). Mirrored in cortex-gateway/index.js (MCP_HTTP_PATH).
MCP_HTTP_PATH = "/mcp"
NEO4J_LIVENESS_CHECK_S = float(os.environ.get("NEO4J_LIVENESS_CHECK_S", "30"))
NEO4J_WARMUP_MAX_S = float(os.environ.get("NEO4J_WARMUP_MAX_S", "30"))
# Neo4j connection factory (neo4j-connection-factory-design-2026-11-16.md, S2-79): the trust store is explicit, the same
# on every machine and image. NEO4J_TRUST = certifi (Mozilla's list, pinned in requirements) | system | <absolute path>.
NEO4J_TRUST_CERTIFI = "certifi"
NEO4J_TRUST_SYSTEM = "system"
NEO4J_TRUST_DEFAULT = NEO4J_TRUST_CERTIFI
NEO4J_MAX_POOL_SIZE = int(os.environ.get("NEO4J_MAX_POOL_SIZE", "100"))     # the driver's default, made explicit
NEO4J_CONNECTION_TIMEOUT_S = float(os.environ.get("NEO4J_CONNECTION_TIMEOUT_S", "30"))
NEO4J_HEALTH_CHECK_TIMEOUT_S = 5   # a hung or unreachable Aura fails the status check quickly
NEO4J_WARMUP_RETRY_S = 2           # pause between warm-up attempts

# Vocabulary consolidation (design 2026-11-09 §5.0): the SYSTEM vocabulary labels whose duplicates are merged, the label
# preference for a survivor on a tie, and names that look plural but are their own product names (never singularized).
VOCABULARY_CONSOLIDATION_LABELS = ["Technology", "Concept", "Tool", "Topic"]
VOCABULARY_SURVIVOR_LABEL_ORDER = ["Technology", "Concept", "Tool", "Topic"]
VOCABULARY_DO_NOT_SINGULARIZE = ["kafka streams", "aws", "analytics", "kubernetes", "redis", "postgres", "series",
                                 "lens", "pandas", "jenkins", "express"]


def get_exclusive_labels(domain: str) -> list:
    """Labels that exist only in this content domain (e.g. podcast → Episode, Podcast, Chunk, Source)."""
    domain = (domain or "").lower()
    if domain not in CONTENT_DOMAINS:
        return []
    own = set(DOMAIN_MANIFESTS[domain]["node_set"])
    others = set()
    for d in CONTENT_DOMAINS:
        if d != domain:
            others |= set(DOMAIN_MANIFESTS[d]["node_set"])
    return sorted(own - others - set(SHARED_ENTITY_LABELS) - _NOT_PROVENANCE_LABELS)


# Domains behind a feature flag; any domain not listed here is always on.
DOMAIN_FEATURE_FLAGS = {"document": ENABLE_DOCUMENT_DOMAIN}


def is_domain_enabled(domain: str) -> bool:
    return DOMAIN_FEATURE_FLAGS.get(domain, True)


# Domain ids and aliases (domain-id-aliases-design-2026-11-16.md): one id per domain (the DOMAIN_MANIFESTS key); aliases
# and the gateway's external signal are manifest data. No hand-written id↔alias tables anywhere else.
def _build_domain_names() -> dict:
    names = {}
    for domain_id, manifest in DOMAIN_MANIFESTS.items():
        for name in [domain_id, *manifest.get("aliases", [])]:
            key = name.strip().lower()
            if names.get(key, domain_id) != domain_id:
                raise ValueError(f"domain name {name!r} used by {names[key]!r} and {domain_id!r}")
            names[key] = domain_id
    return names


_DOMAIN_NAMES = _build_domain_names()


def canonical_domain(name):
    """A domain id or alias → the domain id; None when unknown (never a guess)."""
    return _DOMAIN_NAMES.get(str(name or "").strip().lower())


def domain_aliases(domain_id: str) -> list:
    return list(DOMAIN_MANIFESTS.get(canonical_domain(domain_id) or "", {}).get("aliases", []))


def external_signal(domain_id: str) -> str:
    """The name the gateway routes with and sends to the browser (manifest `external_signal`, else the id)."""
    d = canonical_domain(domain_id)
    return DOMAIN_MANIFESTS[d].get("external_signal", d) if d else domain_id


def get_bridge_source_kinds(domain: str) -> dict:
    """Kind word → labels for one domain (manifest `bridge_source_kinds`); empty when the domain has none."""
    return dict(DOMAIN_MANIFESTS.get(domain, {}).get("bridge_source_kinds", {}))


def get_bridge_source_kind_labels() -> list:
    """Every label any domain lists as a bridge-source kind: the only labels person_work_items may read."""
    return sorted({l for m in DOMAIN_MANIFESTS.values() for ls in m.get("bridge_source_kinds", {}).values() for l in ls})


def get_bridge_target_domains() -> list:
    """Content domains offered as bridge targets (manifest `bridge_target`), in CONTENT_DOMAINS order,
    leaving out domains whose feature flag is off."""
    return [d for d in CONTENT_DOMAINS
            if DOMAIN_MANIFESTS[d].get("bridge_target") and is_domain_enabled(d)]


def get_source_domains(labels) -> list:
    """Content domains a node belongs to, judged by its exclusive labels. Empty for a node that has
    only shared labels (e.g. a Concept), which belongs to no single domain."""
    node_labels = set(labels or [])
    return [d for d in CONTENT_DOMAINS if node_labels & set(get_exclusive_labels(d))]


def get_other_exclusive_labels(domain: str) -> list:
    """Labels exclusive to some *other* content domain (cross-domain design 2026-11-09 §4.4). A node carrying
    one of these and none of `domain`'s own exclusive labels is the other domain's content: single-domain
    search excludes it at the query (Invariant 7), and bridges do not count it as a `domain` target.
    Empty for a non-content domain ("all", unknown)."""
    domain = (domain or "").lower()
    if domain not in CONTENT_DOMAINS:
        return []
    own = set(get_exclusive_labels(domain))
    return sorted({l for d in CONTENT_DOMAINS if d != domain for l in get_exclusive_labels(d)} - own)


def resolve_bridge_target_domains(requested, source_labels) -> list:
    """Turn a bridge request's domain list into concrete bridge-target domains.
    - "auto": every offered domain the source does not belong to (all of them for a source with
      only shared labels, or if the source belongs to every offered domain).
    - Named domains are kept as asked, including the source's own domain.
    - Unknown or disabled names are dropped. Result is in CONTENT_DOMAINS order, de-duplicated."""
    offered = get_bridge_target_domains()
    asked = [canonical_domain(r) or str(r).strip().lower() for r in (requested or [BRIDGE_AUTO_DOMAINS]) if r]
    chosen = {d for d in asked if d in offered}
    if BRIDGE_AUTO_DOMAINS in asked:
        own = set(get_source_domains(source_labels))
        chosen |= {d for d in offered if d not in own} or set(offered)
    return [d for d in offered if d in chosen]


def classify_bridge_candidate(labels, domain: str) -> str:
    """AP-29, bridge variant. Returns:
    - "no": hidden from the graph in this domain; or carries another content domain's exclusive
      label and none of this one's (a ThoughtLeadership+Publication node is career, not podcast);
      or has no label this domain targets;
    - "yes": has a label exclusive to the domain, or a domain label that is not a shared label;
    - "provenance": has a shared label (Concept, Technology, Person, Topic, ReferenceLink); it counts
      only if linked to a node (other than the bridge source) with a label exclusive to the domain —
      the caller checks that against the graph. Unlike search, SYSTEM/PUBLIC is not enough here:
      built-in vocabulary is shared by every domain, so it is no evidence of the target domain."""
    node_labels = set(labels or [])
    if node_labels & set(get_visual_deny_list(domain)):
        return "no"
    if node_labels & set(get_exclusive_labels(domain)):
        return "yes"
    if node_labels & set(get_other_exclusive_labels(domain)):
        return "no"
    target_labels = set(DOMAIN_MANIFESTS[domain]["node_set"]) | set(SHARED_ENTITY_LABELS)
    if not node_labels & target_labels:
        return "no"
    if node_labels & set(SHARED_ENTITY_LABELS):
        return "provenance"
    return "yes"


def get_domain_display_name(domain: str) -> str:
    return DOMAIN_MANIFESTS.get(canonical_domain(domain) or "", {}).get("display_name", domain)


# ── Bento panel layouts (bridge-discovery-and-bento-panel-design-2026-11-03.md §4.2) ─────────────────
# The server picks a node's layout from its own labels (never the chat's domain) and returns it with the
# node details as `panel_layout`; the panel draws the listed sections in order and contains no type
# lists. A section with no data for this user is hidden by the panel. Section ids are the panel's
# renderers (cortex-chat-ui/components/BentoDetailPanel.tsx PANEL_SECTIONS; a test keeps them equal).
# "half": the panel puts consecutive half-width sections side by side.
PANEL_SECTION_IDS = [
    "description", "people", "published", "topics", "excerpts", "tech_stack", "timeline",
    "career_ledger", "source_document", "sections_outline", "live_source", "resources",
    "narrative", "bridge",
]
PANEL_OUTLINE_MAX = 12   # sections listed in a document's Outline (top levels first)
PANEL_OUTLINE_MIN_LEVEL = 1   # level 0 is the document root (repeats the title)
PANEL_OUTLINE_MAX_LEVEL = 2


def _sec(section_id: str, title: str, half: bool = False) -> dict:
    return {"id": section_id, "title": title, **({"width": "half"} if half else {})}


_NARRATIVE = _sec("narrative", "Narrative")
_RESOURCES = _sec("resources", "Resource Gallery")
_BRIDGE = _sec("bridge", "Knowledge Bridge")
_TOPICS = _sec("topics", "Topics & Concepts")

PANEL_LAYOUTS = {
    # Any node that has no domain of its own (Concept, Technology, Person, Topic…) or an unknown type:
    # a new ingestor works with no UI change.
    "default": {
        "sections": [_sec("description", "Summary"), _TOPICS, _NARRATIVE, _RESOURCES, _BRIDGE],
        "primary_action": "Open Resource",
    },
    # By content domain (get_source_domains on the node's labels).
    "domains": {
        "podcast": {
            "sections": [_sec("description", "Episode Summary"), _sec("people", "Guests", half=True),
                         _sec("published", "Published", half=True), _TOPICS,
                         _sec("excerpts", "Transcript Highlights"), _NARRATIVE, _RESOURCES, _BRIDGE],
            "primary_action": "Open Episode",
        },
        "professional": {
            "sections": [_sec("description", "Impact Context"), _sec("tech_stack", "Core Stack", half=True),
                         _sec("timeline", "Timeline", half=True), _RESOURCES, _NARRATIVE, _BRIDGE],
            "primary_action": "Open Resource",
        },
        "website": {
            "sections": [_sec("description", "About This Source"), _sec("live_source", "Live Source"),
                         _TOPICS, _RESOURCES, _NARRATIVE, _BRIDGE],
            "primary_action": "Open Source",
        },
        "document": {
            "sections": [_sec("description", "About This Document"), _sec("source_document", "Source Document"),
                         _sec("sections_outline", "Outline"), _TOPICS, _NARRATIVE, _RESOURCES, _BRIDGE],
            "primary_action": "Open Resource",
        },
    },
    # Per-type overrides; checked before the domain.
    "types": {
        "Podcast": {
            "sections": [_sec("description", "About This Podcast"), _sec("people", "Hosts"), _TOPICS,
                         _NARRATIVE, _RESOURCES, _BRIDGE],
            "primary_action": "Open Podcast",
        },
        "Company": {
            "sections": [_sec("description", "Impact Context"), _sec("career_ledger", "Career Ledger"),
                         _sec("tech_stack", "Core Stack", half=True), _sec("timeline", "Timeline", half=True),
                         _RESOURCES, _NARRATIVE, _BRIDGE],
            "primary_action": "Open Resource",
        },
        # Section headers organize the graph; they have no content of their own.
        "Category": {"sections": [_sec("description", "Summary"), _NARRATIVE], "primary_action": "Open Resource"},
    },
}


def get_panel_layout(labels) -> dict:
    """The Bento panel layout for a node with these labels: a per-type override (labels in order), else
    the layout of the first content domain the node belongs to (exclusive labels), else the default.
    Returns a copy with `layout` naming what was chosen ("type:Company", "domain:podcast", "default")."""
    import copy
    for label in labels or []:
        if label in PANEL_LAYOUTS["types"]:
            return {**copy.deepcopy(PANEL_LAYOUTS["types"][label]), "layout": f"type:{label}"}
    for domain in get_source_domains(labels):
        if domain in PANEL_LAYOUTS["domains"]:
            return {**copy.deepcopy(PANEL_LAYOUTS["domains"][domain]), "layout": f"domain:{domain}"}
    return {**copy.deepcopy(PANEL_LAYOUTS["default"]), "layout": "default"}

# Profile links (guest-access design 2026-12-01 §4, S2-100 A): the node types a profile shows when it opens, reached
# from the Person through traversal relationships. Built-in vocabulary (skills, tools, technologies) is left for
# double-click expand so the first view stays a readable career map; notes are never shown to a link
# (schema_guard.GUEST_EXCLUDED_LABELS).
PROFILE_GRAPH_LABELS = [
    "Category", "Company", "Role", "Project", "Startup", "Hackathon", "Certification", "ThoughtLeadership",
    "Publication", "OpenSource", "SocialLearning", "Community", "ProfessionalEducation", "Degree", "Institution",
]
PROFILE_GRAPH_DEPTH = 3
# Grouper types whose panel lists their members (S2-100 B): a Category or Company shows the items under it.
MEMBER_LIST_LABELS = ["Category", "Company"]
# A node with several type labels shows the most specific one (a Hackathon is also a Project). Neo4j does not keep
# label order, so "the first label" is not a type. Same order as expand_node_topology's EntityType CASE.
TYPE_LABEL_PRECEDENCE = [
    "Category", "Role", "Hackathon", "ThoughtLeadership", "Startup", "Company", "ProfessionalEducation",
    "Certification", "OpenSource", "SocialLearning", "Publication", "Project",
]


def display_type(labels) -> str:
    """The type a node shows: the first of TYPE_LABEL_PRECEDENCE it carries, else its first non-marker label."""
    labels = list(labels or [])
    for label in TYPE_LABEL_PRECEDENCE:
        if label in labels:
            return label
    typed = [l for l in labels if l not in NON_TYPE_LABELS]
    return (typed or labels or [""])[0]

