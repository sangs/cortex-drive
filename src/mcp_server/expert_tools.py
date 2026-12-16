"""
Expert Tools for Neo4j Podcast Episode Graph
"""

from openai import OpenAI
from local_env import load_dotenv  # D-37: .env + Secret Manager (local only)

load_dotenv()
import os
import json
from tool_errors import tool_error_json   # Neo4j outage → error_code graph_unavailable (S2-90)
import numpy as np
import re
from typing import List, Dict, Any, Optional, cast, LiteralString
from neo4j_serialization import neo4j_default, neo4j_json_dumps


# ── Helpers for the Bento panel "in this view" summary (ExpertTools._render_view_summary) ──
_YEAR_RE = re.compile(r"\b(19|20)\d{2}\b")
_IRREGULAR_PLURALS = {"Person": "People"}


def _date_expression(var: str) -> str:
    """The display-date expression already used by the context queries, for node variable `var`."""
    return (f"coalesce({var}.displayDate, {var}.startDate + (CASE WHEN {var}.endDate IS NOT NULL "
            f"THEN \"-\" + {var}.endDate ELSE \"\" END), {var}.date, toString({var}.year), "
            f"{var}.published_at, {var}.aired_date)")


def _display_type(labels) -> str:
    """A node's type for the summary: its first label that names a type (not e.g. Embeddable)."""
    from domain_registry import NON_TYPE_LABELS
    for label in labels or []:
        if label not in NON_TYPE_LABELS:
            return label
    return "Node"


def _plural(count: int, word: str) -> str:
    if count == 1:
        return word
    if word in _IRREGULAR_PLURALS:
        return _IRREGULAR_PLURALS[word]
    if word.endswith("y") and word[-2:-1].lower() not in "aeiou":
        return word[:-1] + "ies"
    if word.endswith(("s", "x", "ch", "sh")):
        return word + "es"
    return word + "s"


def _join_words(items: list) -> str:
    items = [str(i) for i in items if i]
    if len(items) <= 1:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


# ── Shared Neo4j driver ──────────────────────────────────────────────────────────────────────────────────────────────
# One pool per process (cold-start fix 2026-11-12), now created by neo4j_connection with an explicit trust store
# (S2-79, 2026-11-16). These names stay as aliases for one release; new code imports neo4j_connection directly.
from neo4j_connection import get_driver as get_shared_driver, warm as warm_neo4j  # noqa: E402
from usage_log import record_response, ensure_openai_allowed, FEATURE_SEARCH_EMBED  # noqa: E402 — FinOps (S2-83)


class TooManyNodeIds(ValueError):
    """A request named more node ids than one call may classify (D-42 review B3): refuse, never truncate silently."""
    def __init__(self, count: int, limit: int):
        super().__init__(f"too many node ids: {count} (limit {limit})")
        self.count, self.limit = count, limit


def _bounded_ids(node_ids, limit: int, dedupe: bool = True) -> list:
    ids = [str(i) for i in (node_ids or []) if i]
    if dedupe:
        ids = list(dict.fromkeys(ids))
    if len(ids) > limit:
        raise TooManyNodeIds(len(ids), limit)
    return ids


class ExpertTools:
    """Expert tools for querying the Neo4j podcast episode graph"""
    
    def __init__(self, tenant_id: str, requesting_user_id: str = "", guest_share_anchor: str = "", allowed_ids: list = None):
        self.tenant_id = tenant_id
        self.requesting_user_id = requesting_user_id
        self.guest_share_anchor = guest_share_anchor
        # None = Permify not configured; use tenant_id fallback. [] = configured but empty (restricted).
        self.allowed_ids = allowed_ids
        # Initialize clients
        self.client = OpenAI(api_key=os.environ.get("OPENAI_API_KEY"))
        self.driver = get_shared_driver()
    
    def _has_tenant_visibility(self) -> bool:
        """
        True only for the owner (requesting_user_id == OWNER_USER_ID) and for internal calls that
        carry no end-user identity (composition subtree, ingestion). S2-42, 2026-10-23: every other
        signed-in user (an invited person, the trial identity) and every guest link sees only what
        Permify allows. Before this, any member of the owner's tenant saw the whole tenant through
        the tenant_id fallback below.
        """
        if self.guest_share_anchor:
            return False
        if not self.requesting_user_id:
            return True
        owner_user_id = os.environ.get("OWNER_USER_ID", "")
        return bool(owner_user_id) and self.requesting_user_id == owner_user_id

    # S2-50 §3b (2026-11-23): content transferred to a steward stays out of that steward's chat answers until they
    # choose "Keep as mine" (which removes transfer_id). Set by the chat server (MCP) and Bento's chat-facing routes;
    # node details and the transfer's own graph view still show it (the steward owns it). Others it was shared with
    # are unaffected: the rule only matches nodes the requester owns.
    exclude_in_review_transfers = False

    # S3-7: tiers a guest link may see. Production never changes it; live tests set it on an instance to include the
    # test tenant, because tests may not write PUBLIC data (tests/test_tenant.py).
    link_visible_tenants = None   # None = schema_guard.VISIBLE_TO_EVERYONE_TENANTS

    def _link_tenants(self) -> list:
        from schema_guard import VISIBLE_TO_EVERYONE_TENANTS
        return list(self.link_visible_tenants or VISIBLE_TO_EVERYONE_TENANTS)

    def _get_security_clause(self, node_var: str) -> str:
        clause = self._base_security_clause(node_var)
        if self._is_link_principal():   # D-21: labels a guest never receives (schema_guard.GUEST_EXCLUDED_LABELS)
            from schema_guard import GUEST_EXCLUDED_LABELS
            excluded = " OR ".join(f"{node_var}:{label}" for label in GUEST_EXCLUDED_LABELS)
            if excluded:
                clause = f"({clause} AND NOT ({excluded}))"
        if self.exclude_in_review_transfers and self.requesting_user_id:
            clause = (f"({clause} AND NOT ({node_var}.transfer_id IS NOT NULL "
                      f"AND {node_var}.owner_id = $transfer_review_owner))")
        return clause

    def _is_link_principal(self) -> bool:
        """A guest: the request runs as a share link (`share_link:<id>`) or a legacy guest anchor (D-21)."""
        from schema_guard import SHARE_LINK_SUBJECT_PREFIX
        return bool(self.guest_share_anchor) or str(self.requesting_user_id or "").startswith(SHARE_LINK_SUBJECT_PREFIX)

    def _base_security_clause(self, node_var: str) -> str:
        """
        Authorization clause.
        - Owner / internal: Permify allowlist + tenant_id fallback (defense-in-depth against nodes
          missing Permify tuples, S2-41); tenant_id only when Permify is not configured or failed
          (allowed_ids=None). For the owner the fallback skips nodes another user added
          (`owner_id` set and not the owner): their Private content is reachable only through
          Permify, like for anyone else (2026-10-28, roles doc §4). Internal calls keep the full tenant.
        - Everyone else: strictly the Permify allowlist + SYSTEM/PUBLIC landmarks. allowed_ids=None
          (Permify unconfigured or failed) means nothing — fail closed (S2-42).
        """
        if self._is_link_principal():
            # S3-7 (security/guest-links-public-only-design-2026-12-05.md §1.3 step 1): a guest link sees PUBLIC and
            # built-in SYSTEM content only, whatever its roots or Permify allowlist say. No $allowed_ids (AP-2).
            return f"({node_var}.tenant_id IN $everyone_tenants)"
        if not self._has_tenant_visibility():
            return f"({node_var}.node_id IN $allowed_ids OR {node_var}.tenant_id IN ['SYSTEM', 'PUBLIC'])"
        if not self.requesting_user_id:   # internal call: the whole tenant
            if self.allowed_ids is None:
                return f"({node_var}.tenant_id IN ['SYSTEM', 'PUBLIC', $tenant_id])"
            return f"({node_var}.node_id IN $allowed_ids OR {node_var}.tenant_id IN ['SYSTEM', 'PUBLIC', $tenant_id])"
        everyone = f"{node_var}.tenant_id IN ['SYSTEM', 'PUBLIC']"
        tenant_fallback = (f"({node_var}.tenant_id = $tenant_id AND "
                           f"({node_var}.owner_id IS NULL OR {node_var}.owner_id = $fallback_owner_id))")
        if self.allowed_ids is None:
            return f"({everyone} OR {tenant_fallback})"
        return f"({node_var}.node_id IN $allowed_ids OR {everyone} OR {tenant_fallback})"

    def _security_params(self) -> dict:
        """Returns the kwargs for _exec_query matched to _get_security_clause."""
        params = self._base_security_params()
        if self.exclude_in_review_transfers and self.requesting_user_id:
            params["transfer_review_owner"] = self.requesting_user_id
        return params

    def _base_security_params(self) -> dict:
        if self._is_link_principal():   # S3-7: tier only, matches _base_security_clause
            return {"everyone_tenants": self._link_tenants()}
        if not self._has_tenant_visibility():
            return {"allowed_ids": self.allowed_ids or []}
        params = {"tenant_id": self.tenant_id}
        if self.requesting_user_id:
            params["fallback_owner_id"] = self.requesting_user_id
        if self.allowed_ids is not None:
            params["allowed_ids"] = self.allowed_ids
        return params

    def _apply_security(self, query: str, *node_vars: str) -> str:
        """Replace hardcoded $allowed_ids clauses (originally written for OpenFGA) with the dual-mode security clause.
        Used for inline query strings that were written with the allowlist clause hardcoded.
        """
        result = query
        for nv in node_vars:
            old = f"(elementId({nv}) IN $allowed_ids OR {nv}.tenant_id IN ['SYSTEM', 'PUBLIC'])"
            result = result.replace(old, self._get_security_clause(nv))
        return result

    # Node variables that may appear in inline security clauses.
    _INLINE_NODE_VARS = (
        "e", "n", "c", "chunk", "seedEpisode", "similarEpisode",
        "episode", "anchor", "expandedNode", "parentEpisode"
    )

    def _exec_query(self, query: str, **kwargs: Any):
        """Execute a parameterized Cypher query with dual-mode security substitution.
        cast() satisfies Pylance's LiteralString requirement — all user values are $params.
        """
        q = self._apply_security(query, *self._INLINE_NODE_VARS)
        # The owner's fallback clause references $fallback_owner_id; supply it wherever the clause landed
        # (inline substitutions included) and only there, so no call site can miss it or orphan it (AP-2).
        if "$fallback_owner_id" in q:
            kwargs.setdefault("fallback_owner_id", self.requesting_user_id)
        else:
            kwargs.pop("fallback_owner_id", None)
        if "$everyone_tenants" in q:   # S3-7 link clause, same discipline (AP-2)
            kwargs.setdefault("everyone_tenants", self._link_tenants())
        else:
            kwargs.pop("everyone_tenants", None)
        if self._is_link_principal():   # S3-7: a guest never carries an allowlist; [] where an inline query still names it
            if "$allowed_ids" in q:
                kwargs["allowed_ids"] = []
            else:
                kwargs.pop("allowed_ids", None)
        if "$transfer_review_owner" in q:   # S2-50 §3b clause, same discipline (AP-2)
            kwargs.setdefault("transfer_review_owner", self.requesting_user_id)
        else:
            kwargs.pop("transfer_review_owner", None)
        return self.driver.execute_query(cast(LiteralString, q), **kwargs)

    def _fragment_taxonomy_expansion(self, provenance: str = "") -> str:
        """`provenance`: _provenance_clause("expandedNode", domain) for single-domain searches, "" otherwise.
        D-26 (search-expansion-domain-filter-design-2026-12-02.md): expandedNode gets the same domain filter as the
        neighbour step ($allowed_labels + AP-29) BEFORE the $expansion_limit slice, so the scoped slots are spent only
        on nodes the domain can show. "" and a null $allowed_labels keep all / cross-domain searches unchanged."""
        query = """
        // Step 0: Taxonomy Expansion (Identify Anchor Topics from keywords, or from Phase 3
        // semantic widening — node-metadata-embedding-hybrid-retrieval-2026-09-04.md §2.7).
        // $semantic_seed_ids is always passed (empty list when Phase 3's flag is off or its
        // count pre-check didn't trigger it), so this OR is a no-op in that case.
        OPTIONAL MATCH (anchor)
        WHERE (
                (
                  any(label IN labels(anchor) WHERE label IN $anchorLabels)
                  AND any(word IN $keywords WHERE toLower(anchor.name) CONTAINS word)
                )
                OR elementId(anchor) IN $semantic_seed_ids
              )
          AND ({sec_anchor})

        // Find children/related entities AND their parent Episodes - Relaxed traversal
        OPTIONAL MATCH (anchor)-[*0..2]-(expandedNode)
        WHERE ({sec_expanded})
          AND NOT expandedNode:ReferenceLink
          // D-26: empty list (cross_domain) = no restriction, as the main MATCH falls back to discovery labels
          AND ($allowed_labels IS NULL OR size($allowed_labels) = 0
               OR any(label IN labels(expandedNode) WHERE label IN $allowed_labels))
          {provenance}

        OPTIONAL MATCH (expandedNode)<-[:CONTAINS|HAS_SOURCE|MENTIONS*1..3]-(parentEpisode:Episode)
        WHERE ({sec_parent})

        // expandedNode fan-out capped via $expansion_limit — same query text for every caller,
        // only the parameter value differs (SEARCH_EXPANSION_LIMIT_DEFAULT vs _SCOPED in
        // domain_registry.py). anchor/parentEpisode aren't capped: in practice they're already
        // small (anchor = literal keyword-name matches; parentEpisode is reached only via a
        // further, naturally-bounded hop from expandedNode).
        //
        // Anchor admission (Phase 3): a keyword-matched anchor is always admitted — unchanged,
        // direct textual evidence justifies it regardless of connectivity. A semantic-widening-
        // only anchor (matched solely via $semantic_seed_ids) is admitted only on rows where its
        // own [*0..2] expansion found a real expandedNode — a true orphan contributes nothing.
        // collect(DISTINCT ...) drops nulls automatically, so this needs no extra filter step.
        // With $semantic_seed_ids=[], every admitted anchor is keyword-matched by construction
        // and this CASE always evaluates true — byte-identical to the prior unconditional
        // collect(DISTINCT elementId(anchor)).
        // Order expandedNode rows by topical relevance (keyword match on name/description)
        // before the $expansion_limit slice below — found live 2026-09-15: the prior unordered
        // collect()[0..limit] kept whichever rows Neo4j's traversal happened to visit first, not
        // the most relevant ones. The same-day scoped-limit fix (forcing SEARCH_EXPANSION_LIMIT_
        // SCOPED whenever a semantic anchor is admitted) reduced blast radius but couldn't
        // guarantee an irrelevant node wouldn't still win one of the surviving slots — confirmed
        // live: "Federated Knowledge Silos" still appeared for a query about "AI ethics and
        // governance" even after the 62-node explosion was cut to 33. $keywords is already a
        // bound parameter (used above) — no
        // new parameter. Same principle as the existing content-bearing-neighbor ordering in
        // _fragment_neighbor_aggregation just below.
        WITH anchor, expandedNode, parentEpisode,
             CASE WHEN expandedNode IS NOT NULL
                       AND any(word IN $keywords WHERE toLower(coalesce(expandedNode.name, '') + ' ' + coalesce(expandedNode.description, '')) CONTAINS word)
                  THEN 0 ELSE 1 END AS expandedRelevance
        ORDER BY expandedRelevance ASC

        WITH collect(DISTINCT CASE
                        WHEN any(word IN $keywords WHERE toLower(anchor.name) CONTAINS word)
                             OR expandedNode IS NOT NULL
                        THEN elementId(anchor) ELSE null END)
             + collect(DISTINCT elementId(expandedNode))[0..$expansion_limit]
             + collect(DISTINCT elementId(parentEpisode)) AS expanded_ids
        """
        return (query.replace("{provenance}", provenance)
                .replace("{sec_anchor}", self._get_security_clause("anchor"))
                .replace("{sec_expanded}", self._get_security_clause("expandedNode"))
                .replace("{sec_parent}", self._get_security_clause("parentEpisode")))

    def _provenance_clause(self, var: str, domain: str) -> str:
        """M5-4 (design §1.3.5): in a single-domain search a shared-label node (Concept, Technology,
        Person, Topic, ReferenceLink) qualifies for the domain only if it is SYSTEM/PUBLIC or linked to a
        node whose label is exclusive to that domain. Returns "" for "all"/unknown domains (universal
        discovery unchanged). Uses $shared_labels / $exclusive_labels / $other_exclusive_labels — pass
        _provenance_params().

        Search exclusion rule (cross-domain design 2026-11-09 §4.4, Invariant 7): a node carrying a label
        exclusive to another content domain and none of this domain's own is that domain's content and is
        excluded here, at the query — e.g. a Publication+ThoughtLeadership item never enters a podcast
        search. Same rule as bridges (classify_bridge_candidate). The gateway domain guard stays as the
        safety net only."""
        from domain_registry import get_exclusive_labels
        if not get_exclusive_labels(domain):
            return ""
        return (f"AND NOT (any(l IN labels({var}) WHERE l IN $other_exclusive_labels)"
                f" AND NOT any(l IN labels({var}) WHERE l IN $exclusive_labels))"
                f" AND ({var}.tenant_id IN ['SYSTEM', 'PUBLIC']"
                f" OR NOT any(l IN labels({var}) WHERE l IN $shared_labels)"
                f" OR EXISTS {{ MATCH ({var})--(prov) WHERE any(l IN labels(prov) WHERE l IN $exclusive_labels) }})")

    def _provenance_params(self, domain: str) -> dict:
        from domain_registry import get_exclusive_labels, get_other_exclusive_labels, SHARED_ENTITY_LABELS
        exclusive = get_exclusive_labels(domain)
        return {"shared_labels": SHARED_ENTITY_LABELS, "exclusive_labels": exclusive,
                "other_exclusive_labels": get_other_exclusive_labels(domain)} if exclusive else {}

    def _fragment_neighbor_aggregation(self, provenance: str = "") -> str:
        import json
        from domain_registry import get_bridge_label_string
        from schema_guard import TRAVERSAL_RELATIONSHIPS
        bridge_labels = get_bridge_label_string()
        whitelist = json.dumps(TRAVERSAL_RELATIONSHIPS)
        
        query = """
        OPTIONAL MATCH (node)-[r]-(neighbor)
        WHERE neighbor IS NOT NULL
          AND type(r) IN {whitelist}
          AND ({security_clause})
          AND NOT neighbor:{bridge_labels}
          AND ($allowed_labels IS NULL OR any(label IN labels(neighbor) WHERE label IN $allowed_labels))
          {provenance}

        OPTIONAL MATCH (node)-[:USES_TOOL]->(tech:Technology)

        // Prefer content-bearing neighbors (real description/text) before the per-anchor cap
        // below truncates — otherwise the cap keeps whatever Neo4j happened to match first,
        // which can silently drop the most relevant neighbor (see SEARCH_NEIGHBOR_LIMIT_DEFAULT/_SCOPED).
        WITH node, expanded_ids, neighbor, r, tech
        ORDER BY CASE WHEN coalesce(neighbor.description, neighbor.text, "") <> "" THEN 0 ELSE 1 END

        WITH node, expanded_ids,
             collect(DISTINCT neighbor)[0..$neighbor_limit] AS neighbors,
             collect(DISTINCT r)[0..$neighbor_limit] AS rels,
             collect(DISTINCT {
                id: neighbor.node_id,
                name: neighbor.name,
                type: labels(neighbor)[0],
                relationship: type(r),
                target_id: neighbor.node_id
             })[0..$neighbor_limit] AS relationships,
             collect(DISTINCT tech.name) AS technologies,
             collect(DISTINCT (CASE WHEN r.start IS NOT NULL OR r.end IS NOT NULL OR r.date IS NOT NULL THEN {rel_start: r.start, rel_end: r.end, rel_date: r.date, rel_title: coalesce(r.title, r.role)} ELSE null END)) AS relDates
        """
        return (query.replace("{whitelist}", whitelist).replace("{security_clause}", self._get_security_clause("neighbor"))
                .replace("{bridge_labels}", bridge_labels).replace("{provenance}", provenance))

    def _fragment_narrative_aggregation(self) -> str:
        # NOTE (2026-08-03): `:Note`/`HAS_NOTE` are never created anywhere in this codebase —
        # this OPTIONAL MATCH always returns an empty `narratives` collection today. Confirmed
        # non-load-bearing: the real narrative consumer, fetchNodeNarratives() in the gateway,
        # calls get_node_details directly (which correctly uses HAS_PRIVATE_NOTE/PreparatoryNote),
        # not this field. Left intentionally untouched rather than "fixed" to alias
        # PreparatoryNote — investigation (see documents/cortex_master_implementation_tracker.md
        # and documents/security/permission-graph-design.md §"Annotations & Private Context")
        # suggests this is likely inert scaffolding for a different, broader, never-built
        # feature — any user annotating any node — not a typo for the single-author STAR-note
        # PreparatoryNote system that actually shipped. Do not alias the two; if the annotation
        # feature is ever built, it deserves its own node type and its own Permify-based
        # security design (the superseded doc's topological security model doesn't survive the
        # OpenFGA/Permify migration).
        query = """
        // 2. Narrative Enrichment (Notes & Transcripts)
        OPTIONAL MATCH (node)-[:HAS_NOTE]->(note:Note)
        WHERE ({sec_note})

        WITH node, expanded_ids, neighbors, rels, relationships, technologies, relDates,
             collect(DISTINCT note.text) AS narratives,
             apoc.coll.toSet(coalesce(node.links, []) + [node.url, node.link]) AS fused_links
        """
        return query.replace("{sec_note}", self._get_security_clause("note"))

    def _career_context_matches(self, node_var: str = "node") -> tuple:
        """Career dates and employer for each returned node (S2-94).

        Employer: the curated `employer_node_id` property first (no edge, so bridge search can't use employers as
        hubs), then an existing (Company)-[:CONTAINS]->(item) or (item)-[:AT]->(Company) edge.

        Returns (matches, aggregates): OPTIONAL MATCH lines to place after the node is bound, and the two
        collect() expressions (`career_spans`, `employers`) for the following WITH. The dates are returned raw
        (e.g. "06/2021", "Present"); the gateway parses and orders them (utils/career_chronology.js). Every
        matched Person / employer passes the security clause, like every other neighbour.
        """
        from schema_guard import (CAREER_SPAN_RELATIONSHIPS, EMPLOYER_LABEL, EMPLOYER_PROPERTY,
                                  EMPLOYER_CONTAINS_RELATIONSHIP, EMPLOYER_AT_RELATIONSHIP)
        span_types = "|".join(CAREER_SPAN_RELATIONSHIPS)
        matches = (
            f"OPTIONAL MATCH (cspan_p:Person)-[cspan:{span_types}]-({node_var})\n"
            f"        WHERE ({self._get_security_clause('cspan_p')})\n"
            f"        OPTIONAL MATCH (emp_in:{EMPLOYER_LABEL})-[:{EMPLOYER_CONTAINS_RELATIONSHIP}]->({node_var})\n"
            f"        WHERE ({self._get_security_clause('emp_in')})\n"
            f"        OPTIONAL MATCH ({node_var})-[:{EMPLOYER_AT_RELATIONSHIP}]->(emp_at:{EMPLOYER_LABEL})\n"
            f"        WHERE ({self._get_security_clause('emp_at')})\n"
            f"        OPTIONAL MATCH (emp_prop:{EMPLOYER_LABEL})\n"
            f"        WHERE {node_var}.{EMPLOYER_PROPERTY} IS NOT NULL AND emp_prop.node_id = {node_var}.{EMPLOYER_PROPERTY}\n"
            f"          AND ({self._get_security_clause('emp_prop')})"
        )
        aggregates = (
            "collect(DISTINCT CASE WHEN cspan IS NULL THEN null ELSE "
            "{start: cspan.start, end: cspan.end, date: cspan.date, role: coalesce(cspan.title, cspan.role), rel: type(cspan)} END) AS career_spans,\n"
            "             collect(DISTINCT coalesce(emp_prop.name, emp_in.name, emp_at.name)) AS employers"
        )
        return matches, aggregates

    def _sanitize_narrative(self, text: str) -> str:
        """
        Strips internal STAR framework headers (Situation/Task/Action/Result) from text.
        Returns a clean narrative-first string.
        """
        if not text:
            return ""
        # Regex to strip headers (Case-insensitive, handles optional colon/space)
        headers = [r"(?i)Situation:?\s*", r"(?i)Task:?\s*", r"(?i)Action:?\s*", r"(?i)Result:?\s*"]
        clean_text = text
        for h in headers:
            clean_text = re.sub(h, "", clean_text)
        return clean_text.strip()

    def get_embedding(self, question: str, model: str = "text-embedding-3-small") -> List[float]:
        """Get embedding vector for the input question"""
        ensure_openai_allowed()   # owner's pause (FinOps release 5)
        response = record_response(FEATURE_SEARCH_EMBED, self.client.embeddings.create(
            model=model,
            input=question
        ))
        return response.data[0].embedding

    @staticmethod
    def _resolve_embeddable_text(label: str, props: dict) -> str:
        """Builds the text to embed into a node's metadata_embedding — name + description + tags
        ONLY, never a node's full content/all fields (2026-09-04). See
        documents/architecture/node-metadata-embedding-hybrid-retrieval-2026-09-04.md §2.2.

        Reads live Neo4j properties directly, not schema_guard.py's declared Pydantic fields — a
        live per-type audit found the schema unreliable here: TechnologyNode/PersonNode declare no
        description-like field at all despite live data having `description`/`bio` (written by
        seed_resume_graph.py's raw Cypher, which never calls validate_upsert()); TopicNode uses
        `summary`, not `description`; GenericProjectNode has both `description` and `text` as
        separate optional fields; a subset of podcast-guest Person nodes (confirmed live,
        2026-09-08) use `id` — a human-readable name string, unrelated to the UUID `node_id`
        property — instead of `name`/`title`. Fixed priority order, first non-empty value wins at
        each step — deterministic and inspectable, no fuzzy matching.
        """
        name = props.get('name') or props.get('title') or props.get('id') or ''
        desc = (props.get('description') or props.get('bio')
                or props.get('summary') or props.get('text') or '')
        tags = props.get('tags') or props.get('content_categories') or []
        if props.get('category'):  # Skill's existing tag-like field
            tags = [props['category'], *tags]
        tag_part = f" [{', '.join(tags)}]" if tags else ''
        return f"{name} ({label}){tag_part}: {desc}".strip()

    def _semantic_candidate_search(self, query_text: str, allowed_labels: Optional[set] = None, top_k: int = 10, force_enabled: bool = False) -> dict:
        """Security-safe semantic candidate generator over nodeMetadataIndex (Phase 1 of
        documents/architecture/node-metadata-embedding-hybrid-retrieval-2026-09-04.md).

        Returns {node_id: similarity_score} for nodes the caller is actually authorized to see —
        NEVER the raw vector-index result, which has no concept of tenant/security at all. This
        method has zero knowledge of what's citable downstream; it only ever widens a candidate-ID
        set for a caller (e.g. connect_knowledge_on_demand) to decide what to do with — every
        assertion still has to be earned separately by whatever consumes this result.

        Deliberately does NOT resolve `allowed_labels` from a domain-name string itself (2026-09-08,
        found live) — get_authorized_labels()'s manifest keys ("professional", not "career") don't
        match the gateway's domainSignal vocabulary, and a naive narrowing pass would have excluded
        Technology/Concept from "professional" entirely — the exact node types
        connect_knowledge_on_demand's own target_domain_labels fallback (this file, ~line 1722-1729)
        already knows to broaden back in, because they're the cross-domain anchor types this whole
        feature exists to surface. Pushing label resolution to the caller avoids a second,
        potentially-diverging copy of that already-correct, already-tested logic. Pass None for no
        narrowing (caller-authorized-labels-unknown / intentionally broad).

        Gated by domain_registry.ENABLE_SEMANTIC_CANDIDATE_SEARCH — returns {} immediately when
        disabled (default), so every caller degrades to today's behavior with zero code-path
        difference. Wired into connect_knowledge_on_demand (Phase 2) and search_enterprise_graph
        (Phase 3, §2.7).

        force_enabled (2026-09-09, Phase 3): search_enterprise_graph is gated by its own dedicated
        flag, ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH — deliberately independent of
        ENABLE_SEMANTIC_CANDIDATE_SEARCH below, so operators can roll either integration back
        without affecting the other (this tool's blast radius is far larger than
        connect_knowledge_on_demand's). Without this param, this method's own internal
        ENABLE_SEMANTIC_CANDIDATE_SEARCH check would silently make Phase 3 inert whenever Phase 2's
        flag happens to be off, defeating that independence. The caller passes force_enabled=True
        only after it has already checked its own flag — this parameter does not bypass the
        security post-filter below, only the kill-switch check. Defaults False; Phase 2's call site
        is unchanged.
        """
        from domain_registry import (
            ENABLE_SEMANTIC_CANDIDATE_SEARCH, SEMANTIC_OVERFETCH_MULTIPLIER,
            SEMANTIC_CANDIDATE_MIN_SIMILARITY,
        )
        if not (ENABLE_SEMANTIC_CANDIDATE_SEARCH or force_enabled) or not query_text:
            return {}

        query_embedding = self.get_embedding(query_text)
        raw = self._exec_query(
            """
            CALL db.index.vector.queryNodes('nodeMetadataIndex', $fetch_k, $embedding)
            YIELD node, score
            WHERE score >= $min_similarity
            RETURN elementId(node) AS eid, labels(node)[0] AS label, score AS score
            """,
            fetch_k=top_k * SEMANTIC_OVERFETCH_MULTIPLIER,
            embedding=query_embedding,
            min_similarity=SEMANTIC_CANDIDATE_MIN_SIMILARITY,
        )
        candidates = raw.records
        if not candidates:
            return {}

        # Optional label narrowing — caller-supplied, never resolved here (see docstring).
        if allowed_labels:
            candidates = [r for r in candidates if r["label"] in allowed_labels]
        if not candidates:
            return {}

        # Security post-filter, batched — ONE round-trip regardless of candidate count. Vector
        # index queries can't carry a WHERE clause, so this is the only place authorization is
        # actually enforced; without it this becomes a new security hole of the same shape AP-1
        # already fixed for Cypher MATCH. A per-candidate re-check would be N round-trips per
        # caller at real traffic volume — deliberately not built that way (2026-09-08).
        candidate_ids = [r["eid"] for r in candidates]
        sec_result = self._exec_query(
            f"""
            MATCH (n) WHERE elementId(n) IN $candidate_ids AND ({self._get_security_clause('n')})
            RETURN elementId(n) AS eid
            """,
            candidate_ids=candidate_ids,
            **self._security_params(),
        )
        authorized_ids = {r["eid"] for r in sec_result.records}

        return {r["eid"]: r["score"] for r in candidates if r["eid"] in authorized_ids}

    def cosine_similarity(self, vec1: List[float], vec2: List[float]) -> float:
        """Calculate cosine similarity between two vectors"""
        vec1_np = np.array(vec1)
        vec2_np = np.array(vec2)
        
        # Check for dimension mismatch
        if vec1_np.shape != vec2_np.shape:
            raise ValueError(f"Dimension mismatch: vectors have shapes {vec1_np.shape} and {vec2_np.shape}. "
                           f"Both vectors must have the same dimensions for cosine similarity calculation. "
                           f"This usually means the embedding models used for the question and chunks are different.")
        
        dot_product = np.dot(vec1_np, vec2_np)
        norm1 = np.linalg.norm(vec1_np)
        norm2 = np.linalg.norm(vec2_np)
        
        if norm1 == 0 or norm2 == 0:
            return 0
        
        return dot_product / (norm1 * norm2)

    def query_relevant_chunks_gds(self, embedding: List[float], top_k: int = 5) -> List[Dict[str, Any]]:
        """Run vector search + graph query in Neo4j using GDS (requires Aura Professional+)"""
        query = """
        CALL gds.alpha.knn.stream({
            nodeProjection: 'Chunk',
            vectorProperty: 'embedding',
            topK: $top_k,
            queryVector: $embedding
        })
        YIELD nodeId, similarity
        MATCH (chunk:Chunk)-[:BELONGS_TO_SOURCE]->(s:Source)<-[:HAS_SOURCE]-(ep:Episode)
        WHERE id(chunk) = nodeId 
        WHERE (""" + self._get_security_clause("ep") + """)
        RETURN ep.name AS episode_name, 
               ep.number AS episode_number,
               ep.link AS episode_link,
               chunk.text AS text, 
               chunk.startTime AS start_time,
               chunk.endTime AS end_time,
               similarity
        ORDER BY similarity DESC
        LIMIT $top_k
        """
        
        result = self._exec_query(
            query,
            **self._security_params(),
            embedding=embedding,
            top_k=top_k
        )

        # Convert result to list of dictionaries
        chunks = []
        for record in result.records:
            chunks.append({
                'episode_name': record['episode_name'],
                'episode_number': record['episode_number'],
                'episode_link': record['episode_link'],
                'text': record['text'],
                'start_time': record['start_time'],
                'end_time': record['end_time'],
                'similarity': record['similarity']
            })
        
        return chunks

    def query_relevant_chunks_hybrid(self, question: str, top_k: int = 10) -> List[Dict[str, Any]]:
        """
        High-Fidelity Hybrid Search (BM25 + Vector) with Reciprocal Rank Fusion (RRF).
        This eliminates 'Top-K noise' by merging conceptual depth with keyword precision.
        """
        # 1. Get embedding for Vector Search
        embedding = self.get_embedding(question)
        
        # 2. Vector Search (Semantic)
        vector_query = """
        WITH split($question, ' ') AS keywords
        CALL db.index.vector.queryNodes('chunkIndex', $top_k * 2, $embedding)
        YIELD node, score
        RETURN node.text AS text, node.startTime AS start_time, node.endTime AS end_time, score, 'vector' as source
        """
        
        # 3. Keyword Search (BM25)
        keyword_query = """
        WITH split($question, ' ') AS keywords
        CALL db.index.fulltext.queryNodes('chunkTextIndex', $question)
        YIELD node, score
        RETURN node.text AS text, node.startTime AS start_time, node.endTime AS end_time, score, 'keyword' as source
        LIMIT $top_k * 2
        """
        
        try:
            v_res = self._exec_query(
                vector_query,
                embedding=embedding,
                top_k=top_k,
                question=question,
                **self._security_params(),
            )
            k_res = self._exec_query(
                keyword_query,
                question=question,
                top_k=top_k,
                **self._security_params(),
            )
            
            # Reciprocal Rank Fusion (RRF)
            # RRF Score = 1 / (rank + k)
            k_rrf = 60
            fused_scores = {}
            
            # Process Vector Results
            for i, record in enumerate(v_res.records):
                text = record['text']
                fused_scores[text] = fused_scores.get(text, 0) + (1.0 / (i + 1 + k_rrf))
                
            # Process Keyword Results
            for i, record in enumerate(k_res.records):
                text = record['text']
                fused_scores[text] = fused_scores.get(text, 0) + (1.0 / (i + 1 + k_rrf))
            
            # Sort and Get Metadata
            sorted_texts = sorted(fused_scores.items(), key=lambda x: x[1], reverse=True)[:top_k]
            
            # Enhance with Episode Metadata
            final_chunks = []
            for text, rrf_score in sorted_texts:
                meta_query = """
                MATCH (ep:Episode)
                WHERE (""" + self._get_security_clause("ep") + """)
                MATCH (ep)-[:HAS_SOURCE]->(s:Source)-[:CONTAINS]->(chunk:Chunk {text: $text})
                RETURN ep.name AS episode_name, ep.number AS episode_number, ep.link AS episode_link
                LIMIT 1
                """
                meta_res = self._exec_query(
                    meta_query,
                    text=text,
                    **self._security_params(),
                )
                if meta_res.records:
                    meta = meta_res.records[0]
                    final_chunks.append({
                        'episode_name': meta['episode_name'],
                        'episode_number': meta['episode_number'],
                        'episode_link': meta['episode_link'],
                        'text': text,
                        'rrf_score': rrf_score
                    })
            return final_chunks
            
        except Exception as e:
            print(f"Hybrid Search Error: {e}")
            return self.query_relevant_chunks(question, top_k)

    # ── Phase B M5: document evidence (phase-b-m5-document-query-design-2026-10-21.md §1.3.2/§1.3.4) ──
    _LUCENE_SPECIAL = re.compile(r'[+\-&|!(){}\[\]^"~*?:\\/]')

    @staticmethod
    def _meaningful_words(text: str) -> list:
        """Lower-case words of a question/keyword, minus filler and generic document words
        (DOCUMENT_GRAPH_IGNORED_WORDS) and very short words. Shared by the evidence tool's keyword search
        and the document graph view, so both read a question the same way."""
        from schema_guard import DOCUMENT_GRAPH_IGNORED_WORDS, DOCUMENT_GRAPH_MIN_WORD_CHARS
        ignored, words = set(DOCUMENT_GRAPH_IGNORED_WORDS), []
        for w in re.findall(r"[\w\-]+", (text or "").lower()):
            if len(w) >= DOCUMENT_GRAPH_MIN_WORD_CHARS and w not in ignored and w not in words:
                words.append(w)
        return words

    def _document_block_scope(self) -> str:
        """Shared tail of both document searches: the block must sit in the document's CURRENT revision,
        and the caller must be allowed to see both the block and its DocumentSource (security clause on
        each, decided by the caller's role — owner, collaborator, guest)."""
        return f"""
            MATCH (d:DocumentSource)-[:HAS_SECTION]->(sec:Section)-[:HAS_BLOCK]->(b)
            WHERE b.revision_id = d.current_snapshot_id
              AND (size(coalesce(b.text, '')) >= $min_chars OR b.description IS NOT NULL)
              AND {self._get_security_clause("b")}
              AND {self._get_security_clause("d")}
            OPTIONAL MATCH (d)-[:HAS_SNAPSHOT]->(snap:SourceSnapshot {{node_id: d.current_snapshot_id}})
            RETURN b.node_id AS block_id, b.text AS text, b.description AS description, b.type AS type,
                   coalesce(b.derived_by, 'text') AS derived_by, b.page AS page, b.section_path AS section_path,
                   d.node_id AS source_id, d.name AS source_name, d.uri AS uri, d.mime_type AS mime_type,
                   d.current_snapshot_id AS revision_id, toString(snap.fetched_at) AS revision_date,
                   sec.title AS section, score
            ORDER BY score DESC
        """

    def search_document_blocks(self, question: str, top_k: int = None) -> dict:
        """Hybrid (vector + keyword) search over document passages with reciprocal rank fusion.

        Returns {"blocks": [...], "cited_sources": [...]} — each block carries its text (capped), page,
        section and a `citation` whose `cite_url` is built here (never by the LLM, AP-15). Figure
        descriptions written by the vision model (derived_by = vlm) are labelled as AI-generated.
        Failures are returned in-band as {"error": ...} (AP-22)."""
        from schema_guard import (DOCUMENT_SEARCH_TOP_K, DOCUMENT_SEARCH_MAX_PER_SOURCE, DOCUMENT_EVIDENCE_MAX_CHARS,
                                  DOCUMENT_SEARCH_RRF_K, DOCUMENT_BLOCK_VECTOR_INDEX, DOCUMENT_BLOCK_TEXT_INDEX,
                                  DOCUMENT_PDF_MIME_TYPES, DOCUMENT_EVIDENCE_MIN_CHARS, DOCUMENT_VECTOR_MIN_SIMILARITY)
        from domain_registry import SEMANTIC_OVERFETCH_MULTIPLIER
        question = (question or "").strip()
        if not question:
            return {"error": "question is required"}
        k = max(1, min(int(top_k or DOCUMENT_SEARCH_TOP_K), DOCUMENT_SEARCH_TOP_K))
        candidates = k * SEMANTIC_OVERFETCH_MULTIPLIER
        scope = self._document_block_scope()
        vector_query = ("CALL db.index.vector.queryNodes($vector_index, $candidates, $embedding) "
                        "YIELD node AS b, score " + scope + " LIMIT $candidates")
        keyword_query = ("CALL db.index.fulltext.queryNodes($text_index, $lucene) YIELD node AS b, score "
                         "WITH b, score LIMIT $candidates " + scope)
        # B: keyword search requires ALL meaningful words; ANY word is a fallback used only for ranking.
        words = [part for w in self._meaningful_words(question) for part in self._LUCENE_SPECIAL.sub(" ", w).split()]
        try:
            embedding = self.get_embedding(question)
            vector = self._exec_query(vector_query, vector_index=DOCUMENT_BLOCK_VECTOR_INDEX, candidates=candidates,
                                      embedding=embedding, min_chars=DOCUMENT_EVIDENCE_MIN_CHARS,
                                      **self._security_params()).records
            all_words, any_word = [], []
            if words:
                all_words = self._exec_query(keyword_query, text_index=DOCUMENT_BLOCK_TEXT_INDEX, lucene=" AND ".join(words),
                                             candidates=candidates, min_chars=DOCUMENT_EVIDENCE_MIN_CHARS,
                                             **self._security_params()).records
                if not all_words and len(words) > 1:
                    any_word = self._exec_query(keyword_query, text_index=DOCUMENT_BLOCK_TEXT_INDEX, lucene=" OR ".join(words),
                                                candidates=candidates, min_chars=DOCUMENT_EVIDENCE_MIN_CHARS,
                                                **self._security_params()).records
        except Exception as e:
            print(f"[DOCS] search_document_blocks failed: {e}")
            return {"error": f"document search failed: {e}"}

        # C: relevance floor — a passage qualifies only if it matched all the words, or its vector similarity
        # reaches DOCUMENT_VECTOR_MIN_SIMILARITY. Unrelated questions therefore return no blocks, and the
        # gateway's "No data found in Cortex-Drive" backstop (AP-25) applies to documents too.
        qualified = {r["block_id"] for r in all_words} | {r["block_id"] for r in vector if r["score"] >= DOCUMENT_VECTOR_MIN_SIMILARITY}
        fused, rows = {}, {}
        for records in (vector, all_words or any_word):
            for rank, r in enumerate(records):
                bid = r["block_id"]
                if bid not in qualified:
                    continue
                fused[bid] = fused.get(bid, 0.0) + 1.0 / (rank + 1 + DOCUMENT_SEARCH_RRF_K)
                rows.setdefault(bid, r)

        blocks, per_source, cited = [], {}, {}
        for bid, score in sorted(fused.items(), key=lambda x: x[1], reverse=True):
            r = rows[bid]
            if per_source.get(r["source_id"], 0) >= DOCUMENT_SEARCH_MAX_PER_SOURCE:
                continue
            text = (r["text"] or r["description"] or "").strip()
            if not text:
                continue
            per_source[r["source_id"]] = per_source.get(r["source_id"], 0) + 1
            page = r["page"]
            is_pdf = (r["mime_type"] or "") in DOCUMENT_PDF_MIME_TYPES
            cite_url = f"{r['uri']}#page={page}" if (is_pdf and page) else r["uri"]
            vlm = r["derived_by"] == "vlm"
            blocks.append({
                "text": text[:DOCUMENT_EVIDENCE_MAX_CHARS],
                "type": r["type"], "derived_by": r["derived_by"], "page": page,
                "section_path": list(r["section_path"] or []), "score": round(score, 6),
                "label": (f"AI-generated figure description (from the figure on p. {page})" if vlm else None),
                "citation": {"source_id": r["source_id"], "source_name": r["source_name"], "uri": r["uri"],
                             "revision_id": r["revision_id"], "revision_date": r["revision_date"],
                             "page": page, "section": r["section"], "cite_url": cite_url},
            })
            cited[r["source_id"]] = r["revision_id"]
            if len(blocks) >= k:
                break
        return {"blocks": blocks,
                "cited_sources": [{"source_id": sid, "current_snapshot_id": rev} for sid, rev in cited.items()]}

    def query_relevant_chunks(self, question: str, top_k: int = 5) -> List[Dict[str, Any]]:
        """Standard Vector Search on Transcript Chunks using the unified 3-small manifold."""
        embedding = self.get_embedding(question)
        
        query = """
        CALL db.index.vector.queryNodes('chunkIndex', $top_k, $embedding)
        YIELD node, score
        MATCH (node)-[:BELONGS_TO_SOURCE]->(s:Source)<-[:HAS_SOURCE]-(ep:Episode)
        WHERE (""" + self._get_security_clause("ep") + """)
        RETURN ep.name AS episode_name, 
               ep.number AS episode_number,
               ep.link AS episode_link,
               node.text AS text, 
               score
        LIMIT $top_k
        """
        
        result = self._exec_query(
            query,
            **self._security_params(),
            embedding=embedding,
            top_k=top_k
        )

        chunks = []
        for record in result.records:
            chunks.append({
                'episode_name': record['episode_name'],
                'episode_number': record['episode_number'],
                'episode_link': record['episode_link'],
                'text': record['text'],
                'similarity': record['score']
            })
        
        return chunks

    def find_episodes_by_topic(self, question: str) -> str:
        """
        Search for episodes that contain specific topics or keywords.
        """
        query = self._apply_security("""
        MATCH (e:Episode)
        WHERE (elementId(e) IN $allowed_ids OR e.tenant_id IN ['SYSTEM', 'PUBLIC'])
        MATCH (e)-[:HAS_TOPIC]->(t:Topic)
        WHERE toLower(t.name) CONTAINS toLower($question) OR
              toLower(e.name) CONTAINS toLower($question) OR
              toLower(e.description) CONTAINS toLower($question)
        RETURN DISTINCT e.name AS episode_name,
               e.number AS episode_number,
               e.link AS episode_link,
               e.description AS description,
               collect(t.name) AS topics,
               $question AS matched_term
        ORDER BY e.number DESC
        LIMIT 10
        """, "e")

        result = self._exec_query(
            query,
            **self._security_params(),
            question=question,
        )
        
        episodes = []
        for record in result.records:
            episodes.append({
                'episode_name': record['episode_name'],
                'episode_number': record['episode_number'],
                'episode_link': record['episode_link'],
                'description': record['description'],
                'topics': record['topics'],
                'matched_term': record['matched_term']
            })
        
        return json.dumps(episodes, indent=2)

    def get_tool_context(self, use_case: Optional[str] = None) -> str:
        """
        Gets the behavior context for how to use & access graph data.
        """
        if use_case:
            query = self._apply_security("MATCH (n:__MetaContext__ {useCase: $use_case}) WHERE (elementId(n) IN $allowed_ids OR n.tenant_id IN ['SYSTEM', 'PUBLIC']) RETURN n.context AS context", "n")
            result = self._exec_query(query, **self._security_params(), use_case=use_case)
        else:
            query = self._apply_security("MATCH (n:__MetaContext__) WHERE (elementId(n) IN $allowed_ids OR n.tenant_id IN ['SYSTEM', 'PUBLIC']) RETURN n.context AS context", "n")
            result = self._exec_query(query, **self._security_params())
            
        if result.records:
            return "\n\n".join([r['context'] for r in result.records if r['context']])
        return "No behavioral instructions found for this graph context."

    def find_episodes_by_people(self, question: str) -> str:
        """
        Search for episodes that feature specific people.
        """
        query = """
        MATCH (p:Person)-[r]-(e:Episode)
        WHERE (""" + self._get_security_clause("e") + """)
          AND toLower(p.name) CONTAINS toLower($question)
        RETURN DISTINCT p.name AS person_name,
               type(r) AS relationship_type,
               e.name AS episode_name,
               e.number AS episode_number,
               e.link AS episode_link,
               $question AS matched_term
        ORDER BY e.number DESC
        LIMIT 10
        """
        
        result = self._exec_query(
            query,
            **self._security_params(),
            question=question,
        )

        people = []
        for record in result.records:
            people.append({
                'person_name': record['person_name'],
                'relationship_type': record['relationship_type'],
                'episode_name': record['episode_name'],
                'episode_number': record['episode_number'],
                'episode_link': record['episode_link'],
                'matched_term': record['matched_term']
            })
        
        return json.dumps(people, indent=2)

    def find_episodes_by_concept(self, question: str) -> str:
        """
        Search for episodes that discuss specific concepts or ideas.
        """
        query = """
        WITH split(toLower($question), ' ') AS keywords
        MATCH (e:Episode)
        WHERE (elementId(e) IN $allowed_ids OR e.tenant_id IN ['SYSTEM', 'PUBLIC'])
        MATCH cpath = (e)-[:HAS_TOPIC|SIMILAR|IS_SIMILAR|DISCUSSES|COVERS_CONCEPT|COVERS_TECHNOLOGY*1..2]-(c)
        WHERE any(label IN labels(c) WHERE label IN ["Concept", "Technology", "Topic"])
          AND ALL(pn IN nodes(cpath) WHERE {sec_pn})
          AND (
            any(word IN keywords WHERE toLower(c.name) CONTAINS word) OR
            any(word IN keywords WHERE toLower(c.description) CONTAINS word)
          )
        RETURN DISTINCT e.name AS episode_name,
               e.number AS episode_number,
               e.link AS episode_link,
               coalesce(c.name, "") AS concept_name,
               left(coalesce(c.description, ""), 300) AS concept_description,
               $question AS matched_term
        ORDER BY e.number DESC
        LIMIT 10
        """

        query = query.replace("{sec_pn}", self._get_security_clause("pn"))   # D-49: every node on the path
        result = self._exec_query(
            query,
            **self._security_params(),
            question=question,
        )

        concepts = []
        for record in result.records:
            concepts.append({
                'episode_name': record['episode_name'],
                'episode_number': record['episode_number'],
                'episode_link': record['episode_link'],
                'concept_name': record['concept_name'],
                'concept_description': record['concept_description'],
                'matched_term': record['matched_term']
            })
        
        return json.dumps(concepts, indent=2)

    def find_episodes_by_technology(self, question: str) -> str:
        """
        Search for episodes that discuss specific technologies or tools.
        """
        query = """
        WITH split(toLower($question), ' ') AS keywords
        MATCH (e:Episode)
        WHERE (elementId(e) IN $allowed_ids OR e.tenant_id IN ['SYSTEM', 'PUBLIC'])
        MATCH tpath = (e)-[:HAS_TOPIC|SIMILAR|IS_SIMILAR|DISCUSSES|COVERS_TECHNOLOGY*1..2]-(tech:Technology)
        WHERE any(word IN keywords WHERE toLower(tech.name) CONTAINS word)
          AND ALL(pn IN nodes(tpath) WHERE {sec_pn})
        RETURN DISTINCT e.name AS episode_name,
               e.number AS episode_number,
               e.link AS episode_link,
               tech.name AS technology_name,
               $question AS matched_term
        ORDER BY e.number DESC
        LIMIT 10
        """

        query = query.replace("{sec_pn}", self._get_security_clause("pn"))   # D-49: every node on the path
        result = self._exec_query(
            query,
            **self._security_params(),
            question=question,
        )
        
        technologies = []
        for record in result.records:
            technologies.append({
                'episode_name': record['episode_name'],
                'episode_number': record['episode_number'],
                'episode_link': record['episode_link'],
                'technology_name': record['technology_name'],
                'matched_term': record['matched_term']
            })
        
        return json.dumps(technologies, indent=2)

    def get_episode_statistics(self) -> str:
        """
        Get statistics about episodes in the database.
        """
        query = """
        MATCH (e:Episode)
        WHERE (elementId(e) IN $allowed_ids OR e.tenant_id IN ['SYSTEM', 'PUBLIC'])
        OPTIONAL MATCH (e)-[:HAS_TOPIC]->(t:Topic) WHERE {sec_t}
        OPTIONAL MATCH (e)-[:HAS_REFERENCE]->(r:ReferenceLink) WHERE {sec_r}
        OPTIONAL MATCH (e)-[:HAS_SOURCE]->(s:Source)-[:CONTAINS]->(c:Chunk) WHERE {sec_s} AND {sec_c}
        RETURN count(DISTINCT e) AS total_episodes,
               count(DISTINCT t) AS total_topics,
               count(DISTINCT r) AS total_reference_links,
               count(DISTINCT c) AS total_chunks
        """

        for v in ("t", "r", "s", "c"):   # D-49: counts only what the viewer may see
            query = query.replace("{sec_%s}" % v, self._get_security_clause(v))
        result = self._exec_query(query, **self._security_params())
        record = result.records[0]
        
        stats = {
            'total_episodes': record['total_episodes'],
            'total_topics': record['total_topics'],
            'total_reference_links': record['total_reference_links'],
            'total_chunks': record['total_chunks']
        }
        
        return json.dumps(stats, indent=2)

    def find_episodes_by_reference(self, reference_string: str) -> str:
        """
        Find episodes that have reference links containing the input string.
        """
        query = """
        MATCH (e:Episode)
        WHERE (elementId(e) IN $allowed_ids OR e.tenant_id IN ['SYSTEM', 'PUBLIC'])
        MATCH (e)-[:HAS_REFERENCE]->(r:ReferenceLink)
        WHERE (toLower(r.url) CONTAINS toLower($reference_string) OR
               toLower(r.text) CONTAINS toLower($reference_string))
          AND {sec_r}
        RETURN e.name AS episode_name,
               e.number AS episode_number,
               e.link AS episode_link,
               e.description AS description,
               r.url AS reference_url,
               r.text AS reference_text,
               $reference_string AS matched_term
        ORDER BY e.number DESC
        """

        query = query.replace("{sec_r}", self._get_security_clause("r"))   # D-49: the reference link itself
        result = self._exec_query(
            query,
            **self._security_params(),
            reference_string=reference_string,
        )
        
        episodes = []
        for record in result.records:
            episodes.append({
                'episode_name': record['episode_name'],
                'episode_number': record['episode_number'],
                'episode_link': record['episode_link'],
                'description': record['description'],
                'reference_url': record['reference_url'],
                'reference_text': record['reference_text'],
                'matched_term': record['matched_term']
            })
        
        return json.dumps(episodes, indent=2)

    def detect_embedding_model(self) -> str:
        """Detect which embedding model was used for chunks by checking dimensions"""
        query = """
        MATCH (c:Chunk)
        WHERE (elementId(c) IN $allowed_ids OR c.tenant_id IN ['SYSTEM', 'PUBLIC'])
          AND c.embedding IS NOT NULL
        RETURN c.embedding AS embedding
        LIMIT 1
        """

        result = self._exec_query(query, **self._security_params())
        if result.records:
            embedding = result.records[0]['embedding']
            if embedding:
                dimension = len(embedding)
                if dimension == 1536:
                    return "text-embedding-3-small"
                elif dimension == 3072:
                    return "text-embedding-3-large"
        return "text-embedding-3-small"

    def search_episodes_gds_by_question(
        self, question: str, k: Optional[int] = 5, limit: Optional[int] = 10
    ) -> str:
        """
        Extended search that combines vector search with GDS KNN relationships.
        """
        question_embedding = self.get_embedding(question, model="text-embedding-3-small")
        
        with self.driver.session() as session:
            _gds_query = self._apply_security("""
                WITH split($question, ' ') AS keywords
                CALL db.index.vector.queryNodes(
                    'chunkIndex',
                    $k,
                    $questionEmbedding
                )
                YIELD node AS chunk, score AS indexScore

                MATCH (seedEpisode:Episode)-[:HAS_SOURCE]->(s:Source)-[:CONTAINS]->(chunk)
                WHERE (elementId(seedEpisode) IN $allowed_ids OR seedEpisode.tenant_id IN ['SYSTEM', 'PUBLIC'])
                OPTIONAL MATCH (seedEpisode)-[r:SEMANTICALLY_SIMILAR_KNN]->(similarEpisode:Episode)
                WHERE (elementId(similarEpisode) IN $allowed_ids OR similarEpisode.tenant_id IN ['SYSTEM', 'PUBLIC'])

                RETURN DISTINCT
                    seedEpisode.name AS SeedEpisode,
                    seedEpisode.number AS SeedEpisodeNumber,
                    indexScore AS SeedEpisode_IndexScore,
                    similarEpisode.name AS SimilarEpisode,
                    similarEpisode.number AS SimilarEpisodeNumber,
                    r.knn_score AS KNN_Similarity_Score
                ORDER BY
                    SeedEpisode_IndexScore DESC,
                    KNN_Similarity_Score DESC
                LIMIT $limit
            """, "seedEpisode", "similarEpisode")
            result = session.run(_gds_query, questionEmbedding=question_embedding, k=k, limit=limit, **self._security_params(), question=question)
            
            results = []
            for record in result:
                results.append({
                    'SeedEpisode': record['SeedEpisode'],
                    'SeedEpisodeNumber': record['SeedEpisodeNumber'],
                    'SeedEpisode_IndexScore': float(record['SeedEpisode_IndexScore']) if record['SeedEpisode_IndexScore'] else None,
                    'SimilarEpisode': record.get('SimilarEpisode'),
                    'SimilarEpisodeNumber': record.get('SimilarEpisodeNumber'),
                    'KNN_Similarity_Score': float(record['KNN_Similarity_Score']) if record.get('KNN_Similarity_Score') else None
                })
            
            return json.dumps(results, indent=2)

    def search_episodes_by_question(self, question: str, k: int = 5) -> str:
        """
        Search for relevant episodes using vector similarity search on chunk embeddings.
        """
        question_embedding = self.get_embedding(question, model="text-embedding-3-small")
        
        with self.driver.session() as session:
            _vec_query = self._apply_security("""
                WITH split($question, ' ') AS keywords
                CALL db.index.vector.queryNodes(
                    'chunkIndex',
                    $k,
                    $questionEmbedding
                )
                YIELD node AS chunk, score
                MATCH (episode:Episode)-[:HAS_SOURCE]->(s:Source)-[:CONTAINS]->(chunk)
                WHERE (elementId(episode) IN $allowed_ids OR episode.tenant_id IN ['SYSTEM', 'PUBLIC'])
                OPTIONAL MATCH (episode)-[:HAS_TOPIC]->(t:Topic)
                OPTIONAL MATCH (p:Person)-[]-(episode)
                RETURN
                    episode.name AS EpisodeTitle,
                    episode.number AS EpisodeNumber,
                    chunk.text AS ChunkContent,
                    score AS SimilarityScore,
                    collect(DISTINCT t.name) AS Topics,
                    collect(DISTINCT p.name) AS People
                ORDER BY
                    SimilarityScore DESC
            """, "episode")
            result = session.run(_vec_query, questionEmbedding=question_embedding, k=k, **self._security_params(), question=question)
            
            results = []
            for record in result:
                results.append({
                    'EpisodeTitle': record['EpisodeTitle'],
                    'EpisodeNumber': record['EpisodeNumber'],
                    'ChunkContent': record['ChunkContent'],
                    'Topics': record['Topics'],
                    'People': record['People'],
                    'SimilarityScore': float(record['SimilarityScore']) if record['SimilarityScore'] else None
                })
            
            return json.dumps(results, indent=2)

    def get_people_by_episode(self, episode_name: str) -> str:
        """
        Find all people associated with a specific episode.
        """
        query = """
        MATCH (e:Episode)-[r]-(p:Person)
        WHERE (elementId(e) IN $allowed_ids OR e.tenant_id IN ['SYSTEM', 'PUBLIC'])
          AND toLower(e.name) CONTAINS toLower($episode_name)
        RETURN p.name AS person_name,
               type(r) AS relationship,
               e.name AS episode_title,
               e.number AS episode_number
        LIMIT 20
        """
        result = self._exec_query(
            query,
            **self._security_params(),
            episode_name=episode_name,
        )

        people = []
        for record in result.records:
            people.append({
                'person_name': record['person_name'],
                'relationship': record['relationship'],
                'episode_title': record['episode_title'],
                'episode_number': record['episode_number']
            })
            
        return json.dumps(people, indent=2)

    def get_episodes_with_cast(self) -> str:
        """
        List all available podcast episodes along with their hosts and guests.
        Use this for broad discovery of the podcast catalog.
        """
        query = """
        MATCH (e:Episode)
        WHERE (elementId(e) IN $allowed_ids OR e.tenant_id IN ['SYSTEM', 'PUBLIC'])
        OPTIONAL MATCH (p:Person)-[r:HOSTS|GUEST_ON]->(e)
        RETURN e.name AS episode_name,
               e.number AS episode_number,
               e.link AS episode_link,
               e.description AS description,
               collect({name: p.name, role: type(r)}) AS cast
        ORDER BY e.number DESC
        """
        result = self._exec_query(query, **self._security_params())
        
        episodes = []
        for record in result.records:
            episodes.append({
                'episode_name': record['episode_name'],
                'episode_number': record['episode_number'],
                'episode_link': record['episode_link'],
                'description': record['description'],
                'cast': record['cast']
            })
            
        return json.dumps(episodes, indent=2)

    def hybrid_discovery(self, question: str, k: int = 5) -> str:
        """
        Native Hybrid Search (GraphRAG): Performs RRF hybrid search on chunks and 
        immediately traverses to parent Episode and related nodes.
        """
        # 1. Get hybrid chunks via RRF
        chunks = self.query_relevant_chunks_hybrid(question, top_k=k)
        
        enriched_results = []
        for chunk_data in chunks:
            # For each chunk, enrich with graph metadata
            episode_name = chunk_data.get('episode_name')
            if not episode_name:
                continue

            query = """
            MATCH (e:Episode {name: $episode_name})
            WHERE (elementId(e) IN $allowed_ids OR e.tenant_id IN ['SYSTEM', 'PUBLIC'])

            OPTIONAL MATCH (p:Person)-[r]-(e)
            WHERE type(r) IN ['HOSTS', 'GUEST_ON']

            OPTIONAL MATCH (e)-[:HAS_TOPIC]->(t:Topic)
            OPTIONAL MATCH (t)-[:COVERS_TECHNOLOGY]->(tech:Technology)

            RETURN e.name AS episode_title,
                   e.number AS episode_number,
                   e.description AS episode_description,
                   e.link AS link,
                   collect(DISTINCT {name: p.name, role: type(r)}) AS participants,
                   collect(DISTINCT t.name) AS topics,
                   collect(DISTINCT tech.name) AS technologies
            LIMIT 1
            """

            try:
                result = self._exec_query(
                    query,
                    **self._security_params(),
                    episode_name=episode_name,
                )
                
                if not result.records:
                    continue
                    
                record = result.records[0]
                relationships = []
                
                for p in (record['participants'] or []):
                    if p and p.get('name'):
                        relationships.append({"target_name": p['name'], "target_type": "Person", "rel_type": p['role']})
                
                for t in (record['topics'] or []):
                    if t:
                        relationships.append({"target_name": t, "target_type": "Topic", "rel_type": "HAS_TOPIC"})
                        
                for tech in (record['technologies'] or []):
                    if tech:
                        relationships.append({"target_name": tech, "target_type": "Technology", "rel_type": "COVERS_TECHNOLOGY"})
                
                enriched_results.append({
                    'name': record['episode_title'],
                    'type': 'Episode',
                    'link': record['link'],
                    'episode_title': record['episode_title'],
                    'episode_number': record['episode_number'],
                    'episode_description': record['episode_description'],
                    'chunk_content': chunk_data['text'],
                    'similarity_score': chunk_data.get('similarity', 0),
                    'rrf_score': chunk_data.get('rrf_score', 0),
                    'relationships': relationships
                })
            except Exception as e:
                print(f"Error enriching chunk {episode_name}: {e}")
                continue
            
        return json.dumps(enriched_results, indent=2)

    def run_cypher_query(self, query: str, requesting_user_id: str = "", schema_readable: bool = False) -> str:
        """
        Execute a raw, READ-ONLY Cypher query for the workspace owner (S2-20, AP-26).

        Defense in depth, each layer independent:
          1. Owner only: requesting_user_id (gateway-assigned, AP-23) must equal OWNER_USER_ID.
          2. Write keywords refused before execution (RAW_CYPHER_WRITE_PATTERNS).
          3. Executed in a READ-access transaction: the database itself rejects any write.
          4. Returned nodes from tenants other than the caller's (and SYSTEM/PUBLIC) are withheld.
        Never offered to the chat LLM or to guests (gateway tool lists).
        """
        from schema_guard import RAW_CYPHER_WRITE_PATTERNS

        owner_user_id = os.environ.get("OWNER_USER_ID", "")
        if not (owner_user_id and requesting_user_id == owner_user_id):
            return json.dumps({"error": "Access Denied: run_cypher_query is restricted to the workspace owner."})
        for pattern in RAW_CYPHER_WRITE_PATTERNS:
            if re.search(pattern, query, re.IGNORECASE):
                return json.dumps({"error": "Query blocked: run_cypher_query is read-only (write or admin keyword found)."})
        try:
            result = self._run_read_only(query)
            rows, withheld = self._filter_foreign_tenant_values([record.data() for record in result.records])
            payload = {"rows": rows}
            if withheld:
                payload["withheld_nodes"] = withheld
            return json.dumps(payload, indent=2, default=neo4j_default)
        except Exception as e:
            return tool_error_json(e)

    def _run_read_only(self, query: str):
        """Execute in a READ-access transaction; Neo4j rejects writes server-side (AccessMode error)."""
        from neo4j import RoutingControl
        return self.driver.execute_query(cast(LiteralString, query), routing_=RoutingControl.READ,
                                         **self._security_params())

    def _filter_foreign_tenant_values(self, rows: list) -> tuple:
        """Withhold any returned node (a dict carrying tenant_id) that belongs to another tenant.
        Scalars (counts, names) can't be attributed and pass through; the tool is owner-only."""
        from schema_guard import RAW_CYPHER_VISIBLE_TENANTS
        visible = set(RAW_CYPHER_VISIBLE_TENANTS) | {self.tenant_id}
        withheld = 0

        def clean(value):
            nonlocal withheld
            if isinstance(value, dict):
                if 'tenant_id' in value and value['tenant_id'] not in visible:
                    withheld += 1
                    return None
                return {k: clean(v) for k, v in value.items()}
            if isinstance(value, list):
                kept = [clean(v) for v in value]
                return [v for v in kept if v is not None]
            return value

        return [clean(row) for row in rows], withheld

    def get_node_details(self, node_id: Optional[str] = None, node_name: Optional[str] = None,
                         visible_node_ids: Optional[list] = None) -> str:
        """
        Fetch all properties and labels for a specific node by its stable node_id UUID or name.

        Also populates `combined_narrative` (2026-08-03; merge behavior reversed 2026-08-06 —
        see documents/architecture/node-context-inference-2026-08-03.md §5 addendum): authored
        PreparatoryNote content (`narratives`) and inferred structural context (via
        infer_context_on_demand's helpers) are composed into one narrative string with inline
        "Authored:"/"Inferred from graph:" labels, so a downstream consumer (e.g. the
        career-domain biographer LLM prompt) can still tell directly-stated fact from
        graph-derived inference apart even though they're now combined. When no authored
        narrative exists, `combined_narrative` is inferred-content-only — it becomes the
        narrative itself rather than being suppressed. `narratives`/`context_summary`/
        `context_facts` remain separately populated too, unchanged, for consumers that want the
        raw fields (e.g. a future "Explain this node" button). Category nodes get none of this
        (structural nodes don't have a distinct narrative — same guard already applied to the
        PreparatoryNote traversal below).

        `panel_narrative` (2026-11-03, design bridge-discovery-and-bento-panel-design-2026-11-03.md
        §3.2 A): what the Bento panel's Narrative block shows. Same "Authored:"/"Inferred from graph:"
        labels, but the inferred part is a plain-language summary of aggregates (counts by type,
        domains, time span, what it shares with the nodes on screen) instead of one sentence per edge.
        `visible_node_ids` is the browser's on-screen list; only ids that pass the security clause are
        used, the rest are dropped silently (§3.3). `combined_narrative` is unchanged: the gateway's
        Q2 writer reads it.
        """
        from domain_registry import get_bridge_label_string
        bridge_labels = get_bridge_label_string()
        sec_m = self._get_security_clause("m")
        # Guest L4 (retro review 2026-12-15): the referenced link, technology and person are returned to the caller,
        # so each passes the same security clause as the node and its notes (no new $params: AP-2).
        sec_ref = self._get_security_clause("ref")
        sec_tech = self._get_security_clause("tech")
        sec_person = self._get_security_clause("person")

        # node_id, when supplied, is authoritative — never OR'd with the name match. An
        # unconditional OR let two DIFFERENT real nodes sharing a display name (e.g. a
        # WebsiteSource page about a technology and the Technology concept node itself)
        # produce an ambiguous match set; with no ORDER BY, Neo4j's LIMIT 1 could return
        # either one non-deterministically — confirmed live 2026-09-25: passing the correct
        # node_id for one node still sometimes returned the other, name-colliding node.
        query = """
        MATCH (n)
        WHERE (
                CASE WHEN $node_id IS NOT NULL AND $node_id <> ''
                     THEN """ + self._id_pred('n', node_id, 'node_id') + """
                     ELSE toLower(n.name) = toLower($node_name)
                END
              )
          AND (""" + self._get_security_clause("n") + """)

        OPTIONAL MATCH (n)-[:HAS_REFERENCE]->(ref:ReferenceLink)
        WHERE (""" + sec_ref + """)
        OPTIONAL MATCH (n)-[:USES_TOOL]->(tech:Technology)
        WHERE (""" + sec_tech + """)
        OPTIONAL MATCH (n)-[:HAS_PRIVATE_NOTE|CONTAINS|CONTRIBUTED_TO*1..2]-(note:PreparatoryNote)
        WHERE (""" + self._get_security_clause("note") + """) AND NOT 'Category' IN labels(n)
        OPTIONAL MATCH (person:Person)-[gRel:GUEST_ON|HOSTS|FEATURE_GUEST|INTERVIEWED_BY]->(n)
        WHERE (""" + sec_person + """)
        OPTIONAL MATCH (n)-[:HAS_SNAPSHOT]->(snap:SourceSnapshot {is_current: true})

        WITH n, labels(n) AS labels,
             collect(DISTINCT coalesce(ref.url, ref.link)) AS ref_urls,
             collect(DISTINCT tech.name) AS technologies,
             collect(DISTINCT note.text) AS narratives,
             collect(DISTINCT CASE WHEN person IS NOT NULL THEN {name: person.name, role: type(gRel)} END) AS guests,
             collect(DISTINCT snap.image_urls)[0] AS image_urls

        RETURN properties(n) AS properties,
               labels,
               ref_urls,
               technologies,
               narratives,
               guests,
               image_urls,
               n.node_id AS node_id,
               elementId(n) AS element_id,
               COUNT { (n)--(m) WHERE NOT m:""" + bridge_labels + """ AND (""" + sec_m + """) } AS degree,
               coalesce(n.name, n.title, n.text, n.url, labels[0]) AS display_name
        LIMIT 1
        """
        result = self._exec_query(
            query,
            **self._security_params(),
            node_id=node_id,
            node_name=node_name,
        )

        if not result.records:
            return json.dumps({"error": "Node not found or access denied."})

        data = result.records[0].data()
        # S2-98: only the properties this caller may see (vectors never; non-owners get the allowlist only).
        from property_policy import visible_properties
        data["properties"] = visible_properties(data.get("properties"), self._has_tenant_visibility())
        # Apply Python Sanitizer to Narratives
        if data.get("narratives"):
            data["narratives"] = [self._sanitize_narrative(n) for n in data["narratives"] if n]

        # Inferred structural context + combined narrative (2026-08-03; merge behavior reversed
        # 2026-08-06 — see documents/architecture/node-context-inference-2026-08-03.md §5
        # addendum) — always attempted alongside the authored narrative above, unless the node
        # is structural (Category). `context_summary`/`context_facts` stay raw-inferred-only,
        # unchanged, for consumers that want them (e.g. a future "Explain this node" button).
        # `combined_narrative` is the new field: authored + inferred composed into one string
        # with inline "Authored:"/"Inferred from graph:" labels — see _render_combined_narrative.
        labels_list = data.get("labels") or []
        if "Category" not in labels_list:
            try:
                keywords = set()
                facts = self._collect_context_facts(data["element_id"], keywords)
                node_row = {
                    "name": data.get("display_name"),
                    "labels": labels_list,
                    "degree": data.get("degree") or 0,
                }
                if facts:
                    data["context_summary"] = self._render_context_summary(node_row, facts, keywords)
                    data["context_facts"] = facts
                    data["context_tier"] = "inferred"
                    data["context_provenance"] = "inferred_structural"
                data["combined_narrative"] = self._render_combined_narrative(
                    data.get("narratives") or [], node_row, facts, keywords
                )
            except Exception as e:
                # Non-fatal — the authored narrative (if any) and placeholder fallback still work.
                print(f"[get_node_details] inferred context collection failed (non-fatal): {e}")
            try:
                type_rows, pair_rows = self._collect_view_summary_rows(
                    data["element_id"], self._clean_visible_ids(visible_node_ids))
                summary = self._render_view_summary(
                    {"name": data.get("display_name"), "labels": labels_list}, type_rows, pair_rows)
                data["panel_narrative"] = self._compose_narrative(
                    data.get("narratives") or [], summary,
                    {"name": data.get("display_name"), "labels": labels_list})
            except Exception as e:
                # Non-fatal — the panel falls back to combined_narrative.
                print(f"[get_node_details] view summary failed (non-fatal): {e}")

        # Bento panel layout (design 2026-11-03 §4.2): chosen from the node's own labels, returned with
        # the details so the panel holds no type lists. Data a section needs that is not already in the
        # record is fetched here only when the layout has that section.
        from domain_registry import get_panel_layout
        layout = get_panel_layout(labels_list)
        data["panel_layout"] = layout
        if any(s["id"] == "sections_outline" for s in layout["sections"]):
            try:
                data["outline"] = self._collect_outline(data["element_id"])
            except Exception as e:
                print(f"[get_node_details] outline failed (non-fatal): {e}")

        return neo4j_json_dumps([data], indent=2)

    def view_source_live(self, url: str) -> str:
        """On-demand live re-fetch of a website source's current content (design doc
        documents/architecture/source-content-surfacing-design-2026-09-24.md, A1).

        Deliberately restricted to URLs already registered as a WebsiteSource.base_url for
        this tenant — this tool fetches server-side from a Cloud Run service, so accepting
        an arbitrary caller-supplied URL would make it an open fetch proxy (SSRF surface,
        including cloud metadata endpoints). Registration + the standard security clause
        double as the access check: an unregistered or inaccessible URL is indistinguishable
        from an unregistered one to the caller.
        """
        query = """
        MATCH (s:WebsiteSource {base_url: $url})
        WHERE (""" + self._get_security_clause("s") + """)
        RETURN count(s) > 0 AS registered
        """
        try:
            result = self._exec_query(query, **self._security_params(), url=url)
            record = result.records[0].data() if result.records else None
            if not record or not record.get("registered"):
                return json.dumps({"error": "URL not found or access denied."})
        except Exception as e:
            return tool_error_json(e)

        from ingestion.adapters.web_url import fetch_and_extract
        try:
            content, _content_hash, image_urls = fetch_and_extract(url)
        except Exception as e:
            return tool_error_json(e)

        from datetime import datetime
        return json.dumps({
            "content": content,
            "image_urls": image_urls,
            "fetched_at": datetime.now().isoformat(),
        })

    def expand_node_topology(self, node_id: Optional[str] = None, node_name: Optional[str] = None) -> str:
        """
        Explore the 1-hop neighborhood of a node by node_id or name.
        """
        import json as _json
        from domain_registry import DISCOVERY_LABELS
        from schema_guard import TRAVERSAL_RELATIONSHIPS
        _traversal_rels = _json.dumps(TRAVERSAL_RELATIONSHIPS)
        query = f"""
        MATCH (node)-[r]-(neighbor)
        WHERE (node.name = $node_name OR node.node_id = $node_id)
          AND ({self._get_security_clause("node")})
          AND type(r) IN {_traversal_rels}
          AND ({self._get_security_clause("neighbor")})
          AND any(label IN labels(neighbor) WHERE label IN $allowed_labels)

        OPTIONAL MATCH (neighbor)-[:HAS_REFERENCE]->(ref:ReferenceLink)

        RETURN
            CASE
                WHEN 'Category' IN labels(neighbor) THEN 'Category'
                WHEN 'Role' IN labels(neighbor) THEN 'Role'
                WHEN 'Hackathon' IN labels(neighbor) THEN 'Hackathon'
                WHEN 'ThoughtLeadership' IN labels(neighbor) THEN 'ThoughtLeadership'
                WHEN 'Startup' IN labels(neighbor) THEN 'Startup'
                WHEN 'Company' IN labels(neighbor) THEN 'Company'
                WHEN 'ProfessionalEducation' IN labels(neighbor) THEN 'ProfessionalEducation'
                WHEN 'Certification' IN labels(neighbor) THEN 'Certification'
                WHEN 'Project' IN labels(neighbor) THEN 'Project'
                ELSE labels(neighbor)[0]
            END AS EntityType,
            properties(neighbor) AS Details,
            collect(DISTINCT ref.url) AS ref_urls,
            type(r) AS RelationshipType
        LIMIT 30
        """
        try:
            result = self._exec_query(
                query,
                node_id=node_id,
                node_name=node_name,
                **self._security_params(),
                allowed_labels=DISCOVERY_LABELS
            )
            
            from property_policy import visible_properties
            full_access = self._has_tenant_visibility()
            output = []
            for record in result.records:
                # S2-98: vectors never; non-owners get the allowlist only.
                details = visible_properties(record["Details"], full_access)
                details.pop("tenant_id", None)
                details["links"] = record["ref_urls"]
                
                output.append({
                    "name": details.get("name") or details.get("text") or details.get("description") or record["EntityType"],
                    "type": record["EntityType"],
                    "Relationship": record["RelationshipType"],
                    "Details": details
                })
            return json.dumps(output, indent=2)
        except Exception as e:
            return tool_error_json(e)

    def _rank_documents(self, words: list) -> list:
        """Document node_ids for the graph view, best first (step 9 finding, 2026-10-27). First the documents
        whose passages the evidence tool cites for the same words (same hybrid search as
        search_document_blocks, so the graph matches the chat's citations), then documents whose title /
        current section titles / linked entity names contain any of the words, then by recency.
        No words → the most recent documents. Visibility rule on every document and passage."""
        from schema_guard import DOCUMENT_GRAPH_MAX_DOCS, DOCUMENT_ENTITY_RELATIONSHIPS
        cited = []
        if words:
            evidence = self.search_document_blocks(" ".join(words))
            for b in evidence.get("blocks", []):
                sid = b["citation"]["source_id"]
                if sid not in cited:
                    cited.append(sid)
        hits_query = f"""
            MATCH (d:DocumentSource)
            WHERE {self._get_security_clause("d")}
            WITH d, [w IN $words WHERE toLower(coalesce(d.name, '')) CONTAINS w
                       OR EXISTS {{ MATCH (d)-[:HAS_SECTION]->(s0:Section)
                                    WHERE s0.revision_id = d.current_snapshot_id
                                      AND toLower(coalesce(s0.title, '')) CONTAINS w }}
                       OR EXISTS {{ MATCH (d)-[r0]->(e0) WHERE type(r0) IN $entity_rels
                                      AND toLower(coalesce(e0.name, '')) CONTAINS w }}] AS hits
            WHERE size($words) = 0 OR size(hits) > 0
            RETURN d.node_id AS id, size(hits) AS hits, toString(d.last_synced_at) AS synced
            ORDER BY hits DESC, synced DESC
        """
        others = [r["id"] for r in self._exec_query(hits_query, words=words, entity_rels=DOCUMENT_ENTITY_RELATIONSHIPS,
                                                     **self._security_params()).records]
        ranked = cited + [d for d in others if d not in cited]
        return ranked[:DOCUMENT_GRAPH_MAX_DOCS]

    def _search_document_graph(self, keyword: str) -> dict:
        """Graph view for the document domain (§1.3.6): matched DocumentSources (title, a current section
        title, or a linked entity name contains the keyword; none given = most recent), their matching
        current Sections and up to DOCUMENT_GRAPH_MAX_ENTITIES linked entities of THAT document only.
        ContentBlocks are never returned (their text goes to the chat with citations). The caller's
        visibility rule applies to every node (AP-1)."""
        from schema_guard import (DOCUMENT_GRAPH_MAX_NODES, DOCUMENT_GRAPH_MAX_ENTITIES,
                                  DOCUMENT_GRAPH_MAX_SECTIONS, DOCUMENT_ENTITY_RELATIONSHIPS, DOCUMENT_ENTITY_LABELS)
        words = self._meaningful_words(keyword)
        try:
            doc_ids = self._rank_documents(words)
            if not doc_ids:
                return {"nodes": [], "links": []}
            query = f"""
                MATCH (d:DocumentSource)
                WHERE d.node_id IN $doc_ids AND {self._get_security_clause("d")}
                OPTIONAL MATCH (d)-[:HAS_SECTION]->(s:Section)
                  WHERE s.revision_id = d.current_snapshot_id AND size($words) > 0
                    AND any(w IN $words WHERE toLower(coalesce(s.title, '')) CONTAINS w)
                    AND {self._get_security_clause("s")}
                WITH d, collect(DISTINCT s)[..$max_sections] AS sections
                OPTIONAL MATCH (d)-[r]->(e)
                  WHERE type(r) IN $entity_rels AND any(l IN labels(e) WHERE l IN $entity_labels)
                    AND {self._get_security_clause("e")}
                WITH d, sections, collect(DISTINCT {{node: e, rel: type(r)}})[..$max_entities] AS entities
                RETURN d, sections, entities
            """
            records = self._exec_query(query, doc_ids=doc_ids, words=words, entity_rels=DOCUMENT_ENTITY_RELATIONSHIPS,
                                       entity_labels=DOCUMENT_ENTITY_LABELS, max_sections=DOCUMENT_GRAPH_MAX_SECTIONS,
                                       max_entities=DOCUMENT_GRAPH_MAX_ENTITIES, **self._security_params()).records
            order = {d: i for i, d in enumerate(doc_ids)}
            records = sorted(records, key=lambda r: order.get(dict(r["d"]).get("node_id"), len(order)))
        except Exception as e:
            print(f"[DOCS] document graph failed: {e}")
            return {"error": f"document graph failed: {e}"}

        nodes, links, seen = [], [], set()

        def add(node, anchor=False):
            if node is None or node.element_id in seen or len(nodes) >= DOCUMENT_GRAPH_MAX_NODES:
                return node is not None and node.element_id in seen
            props = dict(node)
            labels = list(node.labels)
            seen.add(node.element_id)
            nodes.append({"id": node.element_id, "element_id": node.element_id, "node_id": props.get("node_id"),
                          "name": props.get("name") or props.get("title") or "", "type": labels[0] if labels else "",
                          "labels": labels, "description": (props.get("description") or "")[:500],
                          "url": props.get("uri") or props.get("url"), "is_anchor": anchor})
            return True

        for rec in records:
            doc = rec["d"]
            if not add(doc, anchor=True):
                break
            for sec in rec["sections"]:
                if add(sec):
                    links.append({"source": doc.element_id, "target": sec.element_id, "type": "HAS_SECTION"})
            for item in rec["entities"]:
                if item["node"] is not None and add(item["node"]):
                    links.append({"source": doc.element_id, "target": item["node"].element_id, "type": item["rel"]})
        return {"nodes": nodes, "links": links}

    def search_enterprise_graph(self, keyword: str, requesting_user_id: str = "", wants_visual_map: bool = False, domain_intent: str = "all", scoped_expansion: bool = False) -> str:
        """
        Search for entities across the Universal Enterprise Graph dynamically, explicitly crossing boundaries between domains (Podcast/Resume/Federated).

        scoped_expansion: set deterministically by the gateway for bridge/cross_domain entity
        queries only (never LLM-chosen — AP-20 pattern). Caps the taxonomy-expansion anchor
        fan-out to SEARCH_EXPANSION_LIMIT_SCOPED instead of the default practical-no-op limit.
        See domain_registry.py and documents/architecture/search-enterprise-graph-expansion-cap-2026-08-27.md.
        """
        # Phase B M5: the document domain has its own, narrow graph view (design §1.3.6, M5-8).
        if (domain_intent or "").lower() == "document":
            from domain_registry import ENABLE_DOCUMENT_DOMAIN
            if not ENABLE_DOCUMENT_DOMAIN:
                return json.dumps({"error": "document search is not enabled"})
            return json.dumps(self._search_document_graph(keyword))

        # Career cluster shortcut: only fire when the LLM explicitly signals wants_visual_map=True.
        # Keyword-based triggering (checking for "career", "map", etc.) is suppressed because it
        # intercepts Q2 career map queries, returning backbone-only nodes that fail the
        # CAREER_CHAT_NODE_TYPES filter in the gateway and produce ungrounded LLM responses.
        # Either a domain id or an alias ("career") is accepted; everything below compares ids (domain-id-aliases design).
        from domain_registry import canonical_domain
        domain_intent = canonical_domain(domain_intent) or domain_intent
        if wants_visual_map and domain_intent in ("professional", "all"):
            # node_name omitted deliberately (2026-09-14, was a hardcoded literal name) —
            # get_cluster_context falls back to _resolve_primary_subject() for the tenant.
            return self.get_cluster_context(depth=1, backbone_only=True, domain="professional")

        discovery_synonyms = ["portfolio", "overview", "background", "experience", "career", "map"]
        is_discovery_request = any(s in keyword.lower() for s in discovery_synonyms)

        stop_words = {"show", "me", "how", "did", "she", "what", "is", "the", "and", "a", "an", "at", "in", "of", "for", "with", "on", "to", "from", "by"}
        clean_keyword = keyword.lower().replace(".", "").replace(",", "").replace("?", "").replace("!", "")
        keywords = [w for w in clean_keyword.split() if w not in stop_words]
        final_keyword_str = " ".join(keywords) if keywords else keyword

        search_keyword = final_keyword_str
        if is_discovery_request and domain_intent != "podcast":
            search_keyword = "Category " + final_keyword_str if final_keyword_str else "Category"

        from domain_registry import get_authorized_labels, get_backbone_labels, get_anchor_labels
        
        # Reuses the stop_words set defined above (2026-09-10 fix) — previously this filtered only
        # by length (>2 chars), which let common words like "and"/"for"/"with" through into the
        # $keywords Cypher param used for anchor CONTAINS-matching in
        # _fragment_taxonomy_expansion(). Found live: "and" substring-matched several podcast
        # Episode titles (Episode is anchor-eligible for domain_intent="podcast"), and Episodes are
        # large hub nodes — one coincidental match triggered a ~390-node explosion, confirmed
        # present with ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH off too (pre-existing, not a Phase 3
        # regression — Phase 3's testing just exercised a natural-language podcast-domain query
        # with "and" in it for the first time). stop_words already existed and was correctly
        # applied to the `keywords` variable a few lines up — it just never reached this one.
        keywords_list = [w.lower() for w in keyword.split() if len(w) > 2 and w.lower() not in stop_words]
        if not keywords_list:
            keywords_list = [keyword.lower()]
        
        anchor_labels = get_anchor_labels(domain_intent)
        temporal_keywords = ["currently", "working", "now", "present", "active", "recent", "recently", "latest"]
        has_temporal_intent = any(tk in keyword.lower() for tk in temporal_keywords)

        from domain_registry import get_discovery_label_string, get_visual_deny_list
        discovery_labels = get_discovery_label_string()
        visual_deny_list = get_visual_deny_list()

        # AP-1: Build MATCH label string from authorized labels for this domain (inclusion-based).
        # domain_intent="all" falls back to discovery_labels (full union) for cross-domain queries.
        if domain_intent.lower() == "all":
            match_label_string = discovery_labels
        else:
            _authorized = get_authorized_labels(domain_intent) or []
            match_label_string = "|".join(_authorized) if _authorized else discovery_labels

        career_matches, career_aggs = self._career_context_matches("node")   # S2-94 dates + employer
        query = f"""
        {self._fragment_taxonomy_expansion(self._provenance_clause("expandedNode", domain_intent))}

        MATCH (node:{match_label_string})
        WHERE ({self._get_security_clause("node")})
          {self._provenance_clause("node", domain_intent)}
          AND (
                elementId(node) IN expanded_ids
                OR toLower(node.name) CONTAINS toLower($keyword) 
                OR toLower(node.title) CONTAINS toLower($keyword)
                OR toLower(node.description) CONTAINS toLower($keyword)
                OR any(word IN $keywords WHERE toLower(word) = toLower(labels(node)[0]))
          )
        
        {self._fragment_neighbor_aggregation(self._provenance_clause("neighbor", domain_intent))}
        {self._fragment_narrative_aggregation()}
        
        WITH collect(DISTINCT node) AS matchedNodes,
             apoc.coll.flatten(collect(DISTINCT neighbors)) AS allNeighbors,
             apoc.coll.flatten(collect(DISTINCT rels)) AS allRels,
             apoc.coll.flatten(collect(DISTINCT narratives)) AS allNarratives
             
        WITH apoc.coll.toSet(matchedNodes + [n IN allNeighbors WHERE n IS NOT NULL]) AS allNodes,
             [r IN allRels WHERE r IS NOT NULL] AS allRels
             
        UNWIND allNodes AS node
        
        // Final enrichment of each node for the UI
        OPTIONAL MATCH (node)-[:HAS_REFERENCE]->(ref:ReferenceLink)
        OPTIONAL MATCH (node)-[:USES_TOOL]->(tech:Technology)
        OPTIONAL MATCH (node)-[:HAS_NOTE]->(note:Note)
        WHERE ({self._get_security_clause("note")})
        {career_matches}

        WITH node, allNodes, allRels,
             collect(DISTINCT coalesce(ref.url, ref.link, ref.neighborUrl)) AS cluster_ref_urls,
             collect(DISTINCT tech.name) AS cluster_tech_urls,
             collect(DISTINCT note.text) AS notes,
             {career_aggs}

        WITH allNodes, allRels,
             collect(DISTINCT {{
                id: elementId(node),
                node_id: node.node_id,
                name: node.name,
                type: CASE
                    WHEN 'Category' IN labels(node) THEN 'Category'
                    WHEN 'Role' IN labels(node) THEN 'Role'
                    WHEN 'ThoughtLeadership' IN labels(node) THEN 'ThoughtLeadership'
                    WHEN 'Startup' IN labels(node) THEN 'Startup'
                    WHEN 'Company' IN labels(node) THEN 'Company'
                    WHEN 'Project' IN labels(node) THEN 'Project'
                    WHEN 'Episode' IN labels(node) THEN 'Episode'
                    WHEN 'Technology' IN labels(node) THEN 'Technology'
                    WHEN 'Topic' IN labels(node) THEN 'Topic'
                    ELSE labels(node)[0]
                END,
                description: left(coalesce(node.description, node.text, ""), 500),
                text: apoc.text.join(notes, "\n---\n"),
                url: node.url,
                link: node.link,
                links: [l IN apoc.coll.toSet(coalesce(node.links, []) + cluster_ref_urls + [node.url, node.link]) WHERE l IS NOT NULL AND l <> ""],
                technologies: [t IN cluster_tech_urls WHERE t IS NOT NULL AND t <> ""],
                isPresent: node.isPresent,
                endDate: node.endDate,
                endYear: node.endYear,
                year: node.year,
                node_labels: labels(node),   // S2-94. Not `labels`: that key switches on the visual bouncer below
                career_spans: career_spans,
                employer: head(employers),
                candidacy_source: CASE
                    WHEN elementId(node) IN $semantic_seed_ids AND NOT (
                        toLower(node.name) CONTAINS toLower($keyword)
                        OR toLower(node.title) CONTAINS toLower($keyword)
                        OR toLower(node.description) CONTAINS toLower($keyword)
                        OR any(word IN $keywords WHERE toLower(word) = toLower(labels(node)[0]))
                    )
                    THEN 'semantic_widening' ELSE null END
             }}) AS uiNodes

        RETURN uiNodes AS nodes,
               [rel IN allRels WHERE rel IS NOT NULL | {{
                  source: elementId(startNode(rel)),
                  target: elementId(endNode(rel)),
                  type: type(rel)
               }}] AS links
        LIMIT 1
        """
        # Chunk-only semantic fallback (podcast transcripts), zero-results-trigger only.
        #
        # NOT the "Phase 3" of documents/architecture/node-metadata-embedding-hybrid-retrieval-
        # 2026-09-04.md §2.7 (search_enterprise_graph semantic widening via
        # ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH, implemented below). This is an older, narrower,
        # pre-existing mechanism, renamed here
        # 2026-09-08 to stop colliding with that name. Two things make it unable to cover the
        # gap Phase 3 is meant to close:
        #   1. Only fires when the primary CONTAINS query returns ZERO rows (below) — it never
        #      blends with or reranks weak-but-nonzero keyword matches, which is the more common
        #      failure mode (e.g. "AI governance and explainability" matching nothing literal
        #      when a node named "Governance" exists and is the right answer).
        #   2. Reads node.embedding, which is populated only on :Chunk nodes (chunkIndex, podcast
        #      transcript text) — NOT node.metadata_embedding (nodeMetadataIndex, EMBEDDABLE_LABELS:
        #      Company/Project/Person/Technology/etc., built in Phase 0). For professional/career-
        #      domain queries — most of search_enterprise_graph's traffic — this fallback cannot
        #      return anything at all; it can only ever surface podcast chunks.
        embedding = None
        try:
            if len(keywords_list) > 0:
                embedding = self.get_embedding(" ".join(keywords_list))
        except Exception as e:
            print(f"Warning: Failed to fetch embedding for search_enterprise_graph: {e}")

        try:
            # AP-2: get_authorized_labels returns None for "all" → Cypher $allowed_labels IS NULL → neighbor filter bypassed.
            allowed_labels = get_authorized_labels(domain_intent)
            from domain_registry import (
                SEARCH_NEIGHBOR_LIMIT_DEFAULT, SEARCH_NEIGHBOR_LIMIT_SCOPED,
                SEARCH_EXPANSION_LIMIT_DEFAULT, SEARCH_EXPANSION_LIMIT_SCOPED,
            )
            # Phase 3 (2026-09-09): search_enterprise_graph semantic widening — see
            # documents/architecture/node-metadata-embedding-hybrid-retrieval-2026-09-04.md §2.7.
            # Dedicated flag (independent of Phase 2's ENABLE_SEMANTIC_CANDIDATE_SEARCH — this
            # tool's blast radius is far larger). Conditional trigger: a cheap count()-only
            # pre-check runs first; semantic search only fires when keyword matching alone found
            # few results (< SEARCH_SEMANTIC_TRIGGER_MAX_COUNT), avoiding the embedding-API
            # round-trip on the common case where keyword match already succeeds.
            #
            # Deliberately does NOT include the taxonomy-expansion fragment's expanded_ids (found
            # live, 2026-09-09): that expansion matches anchors via CONTAINS on individual
            # tokenized keywords, including short/common ones — a multi-word natural-language
            # query almost always trips one of these loose matches, inflating the count regardless
            # of true relevance and defeating the trigger for exactly the realistic queries this
            # feature exists to help. This pre-check counts only strict, direct evidence (literal
            # name/title/description match on the full keyword, or an exact label-name match) —
            # a cheaper query too, since it skips the expansion fragment entirely.
            semantic_seed_ids: List[str] = []
            from domain_registry import ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH, SEARCH_SEMANTIC_TRIGGER_MAX_COUNT
            if ENABLE_SEMANTIC_SEARCH_ENTERPRISE_GRAPH:
                try:
                    precheck_query = f"""
                    MATCH (node:{match_label_string})
                    WHERE ({self._get_security_clause("node")})
                      AND (
                            toLower(node.name) CONTAINS toLower($keyword)
                            OR toLower(node.title) CONTAINS toLower($keyword)
                            OR toLower(node.description) CONTAINS toLower($keyword)
                            OR any(word IN $keywords WHERE toLower(word) = toLower(labels(node)[0]))
                      )
                    RETURN collect(DISTINCT elementId(node)) AS matched_ids
                    """
                    precheck_result = self._exec_query(
                        precheck_query,
                        **self._security_params(),
                        keyword=keyword,
                        keywords=keywords_list,
                    )
                    strict_matched_ids = set(precheck_result.records[0]["matched_ids"]) if precheck_result.records else set()
                    match_count = len(strict_matched_ids)
                    if match_count < SEARCH_SEMANTIC_TRIGGER_MAX_COUNT:
                        semantic_query_text = " ".join(keywords_list) if keywords_list else keyword
                        semantic_candidates = self._semantic_candidate_search(
                            semantic_query_text, allowed_labels=None, top_k=10, force_enabled=True
                        )
                        # Found live 2026-09-12: a query naming a specific entity by name (e.g.
                        # "Sangeetha Ramadurai") near-guarantees that entity is its own top
                        # semantic match — nothing embeds closer to a name than the name's own
                        # node. Granting it the semantic-seed anchor's expanded [*0..2] privileges
                        # (which bypass the anchor_labels type restriction, including for types
                        # like Person that were never anchor-eligible before) let a single query
                        # reach 3 hops out through a chain of authorized-label node types, when
                        # pre-Phase-3 the same entity could only ever reach 1 hop (via direct
                        # neighbor-aggregation). A node already found by strict matching doesn't
                        # need the semantic path's widened reach — it was already going to be
                        # found and returned through the normal path. Same principle as Phase 2's
                        # candidacy_source fix (a node found via both label-match and semantic
                        # search isn't "semantic-only" either).
                        semantic_seed_ids = [eid for eid in semantic_candidates if eid not in strict_matched_ids]
                        print(f"[SEARCH] Phase 3 semantic widening: keyword match_count={match_count} < {SEARCH_SEMANTIC_TRIGGER_MAX_COUNT}, found {len(semantic_candidates)} semantic candidate(s), {len(semantic_seed_ids)} after excluding strict-match duplicates")
                    else:
                        print(f"[SEARCH] Phase 3 semantic widening skipped: keyword match_count={match_count} >= {SEARCH_SEMANTIC_TRIGGER_MAX_COUNT}")
                except Exception as e:
                    print(f"Warning: Phase 3 semantic widening failed, continuing without it: {e}")
                    semantic_seed_ids = []

            # Bug found live 2026-09-15: a semantic-only anchor can be low-degree itself (e.g.
            # "Governance", degree 3) yet still explode via [*0..2] expansion if that anchor
            # happens to sit within 2 hops of a structural hub (e.g. the central Person node) —
            # the 2026-09-12 fix only excluded a semantic candidate ALREADY found via strict
            # matching, it never bounded a semantic-only anchor's own expansion *reach*. Career
            # queries never set scoped_expansion (that's only forced for cross_domain, AP-20), so
            # they got the effectively-uncapped DEFAULT limit — confirmed live: "AI ethics and
            # governance" returned 62 nodes (nearly the whole professional graph), including an
            # unrelated "Federated Knowledge Silos" Category. A semantic match is inherently less
            # certain than a literal one and should never get the generous default, regardless of
            # domain_signal — so any call where Phase 3 actually admitted a semantic anchor now
            # gets the same SCOPED caps cross_domain queries already use. This bounds the blast
            # radius of a single semantic trigger; it does not itself guarantee the surviving
            # nodes are the most topically relevant ones (the Cypher slice isn't relevance-
            # ordered) — see auth-derived-identity-and-bridge-source-config-design-2026-09-12.md-
            # adjacent daily log for the fuller discussion of that limitation.
            use_scoped_limits = scoped_expansion or bool(semantic_seed_ids)
            neighbor_limit = SEARCH_NEIGHBOR_LIMIT_SCOPED if use_scoped_limits else SEARCH_NEIGHBOR_LIMIT_DEFAULT
            expansion_limit = SEARCH_EXPANSION_LIMIT_SCOPED if use_scoped_limits else SEARCH_EXPANSION_LIMIT_DEFAULT

            print(f"[SEARCH] Running '{domain_intent}' enterprise search for user: {requesting_user_id} (scoped_expansion={scoped_expansion}, semantic_anchor_admitted={bool(semantic_seed_ids)})")
            result = self._exec_query(
                query,
                **self._security_params(),
                keyword=keyword,
                keywords=keywords_list,
                anchorLabels=anchor_labels,
                allowed_labels=allowed_labels,
                has_temporal_intent=has_temporal_intent,
                embedding=embedding,
                owner_id=os.environ.get("OWNER_USER_ID"),
                neighbor_limit=neighbor_limit,
                expansion_limit=expansion_limit,
                semantic_seed_ids=semantic_seed_ids,
                **self._provenance_params(domain_intent),
            )

            # --- SELF-CORRECTION FALLBACK (Chunk-only — see comment above embedding=None) ---
            if not result.records and embedding is not None:
                print(f"[SEARCH] No results for '{keyword}'. Attempting broader semantic fallback (Chunk nodes only)...")
                fallback_query = f"""
                MATCH (node)
                WHERE node.embedding IS NOT NULL
                  AND ({self._get_security_clause("node")})
                WITH node, vector.similarity.cosine($embedding, node.embedding) AS score
                WHERE score > 0.7
                WITH node, score
                ORDER BY score DESC
                LIMIT 10
                RETURN collect(node {{ .*, labels: labels(node), temporal_boost: score * 100 }}) AS nodes, [] AS links
                """
                result = self._exec_query(
                    fallback_query,
                    **self._security_params(),
                    embedding=embedding,
                )

            backbone_labels = get_backbone_labels()
            output = []
            if not result.records:
                return json.dumps({"nodes": [], "links": []})
                
            record = result.records[0]
            nodes = record["nodes"]
            # Cypher returns links with source/target as elementId — use directly.
            # Do NOT rebuild from node["relationships"]: that dict uses field "element_id"
            # which is not set (Cypher uses "id"), so rebuilding yields an empty list.
            cypher_links = record["links"]

            # Serialize and Clean nodes
            for node in nodes:
                for k, v in node.items():
                    if hasattr(v, 'iso_format'):
                        node[k] = v.iso_format()
                    elif isinstance(v, list):
                        node[k] = [i.iso_format() if hasattr(i, 'iso_format') else i for i in v]
                node.pop("embedding", None)
                node.pop("tenant_id", None)

            output = nodes

            # 2.5 Narrative Sanitization (Professional Polish)
            # Remove internal STAR headers from notes before they reach the LLM/UI.
            for node in output:
                if node.get("narratives"):
                    node["narratives"] = [self._sanitize_narrative(n) for n in node["narratives"] if n]

            # 3. Visual Bouncer (Cleanliness & Zero-Trust)
            # We keep the narratives for the LLM, but strip the nodes from the Visual Graph.
            # visual_deny_list is already imported and defined above
            
            clean_output = []
            for node in output:
                node_labels = node.get("labels", [])
                if not any(label in visual_deny_list for label in node_labels):
                    clean_output.append(node)
            
            # Filter Cypher links to only those whose endpoints survived the visual bouncer.
            # Nodes use field "id" (= elementId from Cypher), not "element_id".
            valid_ids = {n.get("id") or n.get("element_id") for n in clean_output}
            valid_ids.discard(None)
            final_links = [l for l in cypher_links if l.get("source") in valid_ids and l.get("target") in valid_ids]

            # 4. Role Orbit (Virtual Projection)
            # Center projects around their roles even if roles aren't separate nodes in Neo4j.
            virtual_role_nodes = []
            virtual_role_links = []
            seen_roles = set()
            for node in clean_output:
                if 'Project' in node.get('labels', []) and node.get('role'):
                    role_name = node['role']
                    role_id = f"role_{role_name.lower().replace(' ', '_')}"
                    if role_name not in seen_roles:
                        virtual_role_nodes.append({
                            "id": role_id,
                            "element_id": role_id,
                            "name": role_name,
                            "display_name": role_name,
                            "type": "Role",
                            "labels": ["Role", "VirtualLandmark"],
                            "is_anchor": True
                        })
                        seen_roles.add(role_name)
                    
                    virtual_role_links.append({
                        "source": role_id,
                        "target": node['element_id'],
                        "type": "ROLE_FOR"
                    })
            
            clean_output.extend(virtual_role_nodes)
            final_links.extend(virtual_role_links)

            return json.dumps({"nodes": clean_output, "links": final_links}, indent=2)
        except Exception as e:
            import traceback
            print(f"Error in search_enterprise_graph: {e}")
            traceback.print_exc()
            return tool_error_json(e)



    def explore_graph_schema(self, schema_readable: bool = False) -> str:
        """
        Introspect the Neo4j database to find exactly what Node Labels and Relationships exist.
        """
        if not schema_readable:
            return json.dumps({"error": "Access Denied: Schema Readable permission required to introspect the graph ontology."})

        query = "CALL db.schema.visualization() YIELD relationships RETURN relationships"
        try:
            with self.driver.session() as session:
                res = session.run(query)
                schema_rules = []
                for r in res:
                    for rel in r["relationships"]:
                        start = rel.start_node.labels[0] if rel.start_node.labels else "Unknown"
                        end = rel.end_node.labels[0] if rel.end_node.labels else "Unknown"
                        
                        if rel.type not in ["SIMILAR", "IS_SIMILAR", "SEMANTICALLY_SIMILAR_KNN"]:
                            schema_rules.append(f"({start})-[:{rel.type}]->({end})")
                
                unique_rules = sorted(list(set(schema_rules)))
                return json.dumps({"Active_Database_Schema": unique_rules}, indent=2)
        except Exception as e:
            return tool_error_json(e)

    def _resolve_primary_subject(self) -> Optional[str]:
        """
        Resolve the tenant's default backbone subject — the Person node marked
        is_primary_subject=true for this tenant. Used only as a fallback when a caller
        omits node_name/node_id entirely (e.g. the gateway's deterministic career-backbone
        auto-inject, which no longer hardcodes a literal name — see
        auth-derived-identity-and-bridge-source-config-design-2026-09-12.md §3). An
        LLM-initiated call always supplies node_name explicitly and never reaches this.
        """
        query = f"""
        MATCH (p:Person)
        WHERE p.is_primary_subject = true AND ({self._get_security_clause("p")})
        RETURN p.name AS name
        LIMIT 1
        """
        try:
            result = self._exec_query(query, **self._security_params())
            return result.records[0]["name"] if result.records else None
        except Exception:
            return None

    def get_cluster_context(self, node_name: Optional[str] = None, depth: int = 1, backbone_only: bool = False, domain: str = "all", node_id: Optional[str] = None) -> str:
        """
        Fetch the semantic neighbors and relationships for a specific node to expand the graph view.
        Uses Progressive Discovery (Backbone-First) and Domain Masking to maintain scalability and clarity.
        """
        if not node_name and not node_id:
            node_name = self._resolve_primary_subject()
            if not node_name:
                return json.dumps({"error": "node_name or node_id is required, and no primary subject is configured for this tenant"})
        safe_depth = max(1, min(depth, 2))
        
        # 1. Progressive Discovery Filter
        backbone_filter = ""
        if backbone_only:
            from domain_registry import get_backbone_labels
            backbone_labels_list = get_backbone_labels(domain)
            backbone_filter = "AND any(label IN labels(m) WHERE label IN $backbone_labels_list)"

        # 2. Domain Masking Filter (Positive Schema Sovereignty)
        from domain_registry import get_authorized_labels
        authorized_labels = get_authorized_labels(domain)
        
        domain_filter = ""
        if authorized_labels:
            domain_filter = "AND any(label IN labels(m) WHERE label IN $authorized_labels)"

        from domain_registry import get_discovery_label_string, get_bridge_label_string, get_visual_deny_list
        bridge_labels = get_bridge_label_string()

        # AP-11: neighbor-hop traversal must use the same TRAVERSAL_RELATIONSHIPS whitelist
        # and SYSTEM non-primitive guard as _fragment_neighbor_aggregation, rather than an
        # untyped [*1..depth]. Applied across every node/relationship in the path (not just
        # the terminal `m`), matching the existing ALL(node IN nodes(path) WHERE NOT
        # node:{bridge_labels}) style already used for bridge-label exclusion below.
        from schema_guard import TRAVERSAL_RELATIONSHIPS
        traversal_whitelist = json.dumps(TRAVERSAL_RELATIONSHIPS)

        # Identify the node by node_id (UUID, preferred — durable across a Neo4j
        # restore/recycle event, unlike elementId), elementId (backward compatibility), or
        # name. Kept as two separate guarded parameters — not aliased into one — so a caller
        # that supplies both doesn't have the ID-based match silently discarded, and so the
        # Cypher text itself documents which parameter means what.
        query = """
        MATCH (n)
        WHERE (
              ($node_id <> "" AND (n.node_id = $node_id OR elementId(n) = $node_id))
           OR ($node_name <> "" AND (toLower(n.name) = toLower($node_name) OR n.name CONTAINS $node_name))
        )
          AND ({sec_n})
          AND NOT n:{bridge_labels}
        
        OPTIONAL MATCH path = (n)-[*1..{safe_depth}]-(m)
        WHERE ({sec_m})
          AND ALL(pn IN nodes(path) WHERE {sec_pn})
          AND ALL(node IN nodes(path) WHERE NOT node:{bridge_labels})
          AND ALL(r IN relationships(path) WHERE type(r) IN {traversal_whitelist})
          AND ALL(node IN nodes(path) WHERE node.tenant_id <> 'SYSTEM' OR labels(node)[0] IN ['Technology','Concept','Topic','Category'])
          {backbone_filter}
          {domain_filter}
        
        WITH n, collect(path) AS paths
        UNWIND (CASE WHEN size(paths) = 0 THEN [null] ELSE paths END) AS p
        WITH n, nodes(p) AS pathNodes, relationships(p) AS pathRels
        UNWIND (CASE WHEN pathNodes IS NULL THEN [n] ELSE pathNodes END) AS node
        UNWIND (CASE WHEN pathRels IS NULL THEN [null] ELSE pathRels END) AS rel
        
        OPTIONAL MATCH (node)-[:HAS_REFERENCE]->(ref:ReferenceLink)
        WHERE ({sec_ref})
        OPTIONAL MATCH (node)-[:USES_TOOL]->(tech:Technology)
        WHERE ({sec_tech})
        OPTIONAL MATCH (p:Person)-[roleRel:CURRENTLY_BUILDING|HELD_ROLE|PARTICIPATED_IN|AUTHORED|CO_AUTHORED|CERTIFIED_BY|STUDIED_AT|GRADUATED_FROM|CONTRIBUTED_TO|FEATURE_GUEST|BUILT_DURING]-(node)
        WHERE ({sec_p})

        OPTIONAL MATCH (node)-[:HAS_NOTE]->(note:Note)
        WHERE ({sec_note})
        {career_matches}

        WITH node, rel, roleRel,
             collect(DISTINCT coalesce(ref.url, ref.link, ref.neighborUrl)) AS cluster_ref_urls,
             collect(DISTINCT tech.name) AS cluster_tech_urls,
             collect(DISTINCT note.text) AS notes,
             {career_aggs}

        WITH node, rel, roleRel, cluster_tech_urls, notes, career_spans, employers,
             apoc.coll.toSet(coalesce(node.links, []) + cluster_ref_urls + [node.url, node.link]) AS fused_links

        WITH
             collect(DISTINCT {
                id: elementId(node),
                node_id: node.node_id,
                name: node.name,
                type: CASE
                    WHEN 'Category' IN labels(node) THEN 'Category'
                    WHEN 'Role' IN labels(node) THEN 'Role'
                    WHEN 'Hackathon' IN labels(node) THEN 'Hackathon'
                    WHEN 'ThoughtLeadership' IN labels(node) THEN 'ThoughtLeadership'
                    WHEN 'Startup' IN labels(node) AND 'Project' IN labels(node) THEN 'Startup'
                    WHEN 'Startup' IN labels(node) THEN 'Startup'
                    WHEN 'Company' IN labels(node) THEN 'Company'
                    WHEN 'Degree' IN labels(node) THEN 'Degree'
                    WHEN 'ProfessionalEducation' IN labels(node) THEN 'ProfessionalEducation'
                    WHEN 'Certification' IN labels(node) THEN 'Certification'
                    WHEN 'Project' IN labels(node) THEN 'Project'
                    WHEN 'Episode' IN labels(node) THEN 'Episode'
                    WHEN 'Technology' IN labels(node) THEN 'Technology'
                    WHEN 'Topic' IN labels(node) THEN 'Topic'
                    ELSE labels(node)[0]
                END,
                description: left(coalesce(node.description, node.text, ""), 500),
                text: apoc.text.join(notes, "\n---\n"),
                url: node.url,
                link: node.link,
                aired_date: node.aired_date,
                links: [l IN fused_links WHERE l IS NOT NULL AND l <> ""],
                technologies: [t IN cluster_tech_urls WHERE t IS NOT NULL AND t <> ""],
                displayDate: coalesce(
                    node.displayDate,
                    roleRel.start + (CASE WHEN roleRel.end IS NOT NULL THEN "-" + roleRel.end ELSE "" END),
                    node.startDate + (CASE WHEN node.endDate IS NOT NULL THEN "-" + node.endDate ELSE "" END),
                    roleRel.date,
                    node.date,
                    toString(node.year),
                    node.published_at,
                    "Active"
                ),
                startYear: coalesce(node.startYear, right(roleRel.start, 4), toString(node.year)),
                endYear: coalesce(node.endYear, right(roleRel.end, 4), toString(node.year)),
                isPresent: coalesce(node.isPresent, roleRel.end = "Present", false),
                role: roleRel.role,
                node_labels: labels(node),   // S2-94. Not `labels`: that key switches on the visual bouncer below
                career_spans: career_spans,
                employer: head(employers),
                year: coalesce(
                    toString(node.year),
                    right(roleRel.end, 4),
                    right(roleRel.start, 4),
                    right(roleRel.date, 4),
                    right(node.date, 4),
                    left(node.published_at, 4),
                    "2026"
                )
             }) AS allNodes,
             collect(DISTINCT rel) AS allRels
             
        // Hard node limit for Progressive Discovery
        WITH allNodes[0..50] AS nodes,
             [rel IN allRels WHERE rel IS NOT NULL AND any(n IN allNodes[0..50] WHERE n.id = elementId(startNode(rel))) 
                            AND any(n IN allNodes[0..50] WHERE n.id = elementId(endNode(rel))) | {
                source: elementId(startNode(rel)),
                target: elementId(endNode(rel)),
                type: type(rel)
             }] AS links,
             [n IN allNodes[0..10] | {
                name: n.name,
                type: n.type,
                highlight: left(n.description, 80) + "..."
             }] AS snapshot
             
        RETURN nodes, links, snapshot
        LIMIT 1
        """
        query = query.replace("{safe_depth}", str(safe_depth)).replace("{bridge_labels}", bridge_labels).replace("{backbone_filter}", backbone_filter).replace("{domain_filter}", domain_filter).replace("{traversal_whitelist}", traversal_whitelist)
        career_matches, career_aggs = self._career_context_matches("node")   # S2-94 dates + employer
        query = query.replace("{career_matches}", career_matches).replace("{career_aggs}", career_aggs)
        # D-49 (2026-12-10): every node a path touches is filtered, not only its end node (intermediates are returned),
        # and attached references/technologies too. Engine-independent: this is the Neo4j-side security clause.
        query = (query.replace("{sec_n}", self._get_security_clause("n")).replace("{sec_m}", self._get_security_clause("m"))
                 .replace("{sec_pn}", self._get_security_clause("pn")).replace("{sec_p}", self._get_security_clause("p"))
                 .replace("{sec_note}", self._get_security_clause("note")).replace("{sec_ref}", self._get_security_clause("ref"))
                 .replace("{sec_tech}", self._get_security_clause("tech")))
        try:
            from domain_registry import get_backbone_labels
            backbone_labels_list = get_backbone_labels(domain)
            result = self._exec_query(
                query,
                **self._security_params(),
                node_id=node_id or "",
                node_name=node_name or "",
                backbone_labels_list=backbone_labels_list,
                authorized_labels=authorized_labels,
                keyword="",
                keywords=[],
                anchorLabels=[],
                embedding=None,
                owner_id=os.environ.get("OWNER_USER_ID")
            )
            if not result.records:
                return json.dumps({"error": f"Node '{node_name or node_id}' not found."})
            
            record = result.records[0]
            return json.dumps({
                "nodes": record["nodes"],
                "links": record["links"],
                "snapshot": record["snapshot"]
            }, indent=2)
        except Exception as e:
            return tool_error_json(e)

    def enumerate_bridge_sources(self, domain: str = "professional") -> str:
        """
        Deterministically enumerate real cross-domain bridge-source candidates for a domain,
        type-filtered by domain_registry.py's per-domain bridge_source_labels config. Replaces
        the LLM being instructed (prompt-text only) to search for a fixed keyword like "thought
        leadership" as a first step before calling connect_knowledge_on_demand — live-confirmed
        (2026-09-12) the LLM can skip that step and fabricate a source_node_name instead. Not
        exposed to the LLM's own tool-selection schema (deliberately absent from
        cortex-gateway/index.js's mcpToolsDefinitions) — called only by the gateway itself,
        deterministically, before the LLM ever gets a turn on a cross_domain query. See
        auth-derived-identity-and-bridge-source-config-design-2026-09-12.md §4.
        """
        from domain_registry import DOMAIN_MANIFESTS, canonical_domain
        manifest = DOMAIN_MANIFESTS.get(canonical_domain(domain) or "", {})
        labels = manifest.get("bridge_source_labels", [])
        if not labels:
            return json.dumps({"sources": []})
        query = f"""
        MATCH (n)
        WHERE labels(n)[0] IN $bridge_source_labels
          AND ({self._get_security_clause("n")})
        RETURN n.name AS name, n.node_id AS node_id, elementId(n) AS element_id
        """
        try:
            result = self._exec_query(query, bridge_source_labels=labels, **self._security_params())
            sources = [
                {"name": r["name"], "node_id": r["node_id"], "element_id": r["element_id"]}
                for r in result.records
            ]
            return json.dumps({"sources": sources})
        except Exception as e:
            return tool_error_json(e)

    def person_work_items(self, person_node_ids: list, labels: list, mode: str = "own_work") -> str:
        """
        The items these people are directly linked to, for the gateway's bridge plan (design 2026-11-13 §10, gap 1) and
        its direction check (design 2026-12-15 §3.2). Read-only; the security clause applies to the person and to every
        item. Labels are limited to the manifests' bridge-source kinds. Called only by the gateway (never offered to the LLM).

        mode (design 2026-12-15 §3.2; one definition per role: schema_guard.DIRECTION_ROLES):
          own_work     (default) links the person made: any outgoing link that is not in the `influenced` role's exclude
                       list (consumption, similarity). "Sangeetha's thought leadership" means her items.
          consumption  links the person learned or listened from: the `influencer` role's include list.
        Both match DIRECTED, outgoing from the person: `(p)-[r]->(w)`. Until 2026-12-15 own_work matched undirected, which
        also read `DocumentSource -[MENTIONS]-> Person` as the person's work. An unknown mode returns an error, never a
        guess (fail loudly).
        """
        from domain_registry import (get_bridge_source_kind_labels, BRIDGE_PLAN_WORK_ITEMS_MAX, PERSON_WORK_ROLES,
                                     PERSON_WORK_ROLE_OWNER, PERSON_WORK_MODES, PERSON_WORK_MODE_CONSUMPTION)
        from schema_guard import DIRECTION_ROLES
        if mode not in PERSON_WORK_MODES:
            return json.dumps({"error": f"unknown mode {mode!r}; expected one of {sorted(PERSON_WORK_MODES)}"})
        allowed = set(get_bridge_source_kind_labels())
        wanted = sorted({l for l in (labels or []) if l in allowed})
        ids = [i for i in (person_node_ids or []) if isinstance(i, str) and i]
        if not wanted or not ids:
            return json.dumps({"items": []})
        if mode == PERSON_WORK_MODE_CONSUMPTION:
            rel_filter, rel_params = "type(r) IN $consumption_types", {"consumption_types": DIRECTION_ROLES["influencer"]["include"]}
        else:
            rel_filter, rel_params = "NOT type(r) IN $not_work", {"not_work": DIRECTION_ROLES["influenced"]["exclude"]}
        query = f"""
        MATCH (p) WHERE p.node_id IN $person_ids AND ({self._get_security_clause("p")})
        MATCH (p)-[r]->(w)
        WHERE {rel_filter} AND any(l IN labels(w) WHERE l IN $work_labels)
          AND ({self._get_security_clause("w")})
        RETURN w.node_id AS node_id, w.name AS name, collect(DISTINCT type(r)) AS rel_types
        LIMIT $work_limit
        """
        try:
            result = self._exec_query(query, person_ids=ids, work_labels=wanted, work_limit=BRIDGE_PLAN_WORK_ITEMS_MAX,
                                      **rel_params, **self._security_params())
            role = lambda types: sorted({PERSON_WORK_ROLES.get(t, PERSON_WORK_ROLE_OWNER) for t in types or []}
                                        or {PERSON_WORK_ROLE_OWNER})
            items = [{"node_id": r["node_id"], "name": r["name"], "roles": role(r.get("rel_types")),
                      "rel_types": sorted(r.get("rel_types") or [])}
                     for r in result.records if r["node_id"]]
            return json.dumps({"items": items, "mode": mode, "truncated": len(items) >= BRIDGE_PLAN_WORK_ITEMS_MAX})
        except Exception as e:
            return tool_error_json(e)

    def connect_knowledge_on_demand(
        self,
        source_node_id: Optional[str] = None,
        source_node_name: Optional[str] = None,
        target_domain: str = "all",
        min_anchors: int = 1,
        limit: Optional[int] = None,
        target_node_name: Optional[str] = None,
        query_context: Optional[str] = None,
        target_domains: Optional[list] = None,
        domain_filter: Optional[list] = None,
        visible_node_ids: Optional[list] = None,
        per_domain_limit: Optional[int] = None,
    ) -> str:
        """
        Discover virtual cross-domain knowledge bridges for a specific node.

        per_domain_limit (2026-11-12, step 4c): with domain_filter, the limit for the filtered domain(s) instead of the
        share of `limit` — used by the gateway's streamed bridge route to give unused slots to domains that have more
        (capped at BRIDGE_MAX_LIMIT).

        domain_filter / visible_node_ids (2026-11-10, design 2026-11-09 §4.3, Bento panel progress): the
        panel resolves nothing itself — it sends the same target_domains in one call per offered domain,
        each with domain_filter=[that domain]; the server resolves target_domains as usual, keeps only the
        filtered domains and gives each its share of the limit (ceil(limit / resolved domain count)), so
        the parallel calls together return what one call would. A domain outside the resolved list returns
        an empty result with "skipped": true. visible_node_ids (node_ids on screen, capped at
        CONTEXT_VISIBLE_IDS_MAX) are never returned as targets; they may still connect a path.

        Finds the shortest weighted path — every relationship type is eligible, no
        hardcoded relationship-type whitelist — from the source node to each candidate
        node in the requested domain, within the security/domain-authorized subgraph.
        Path weight applies a logarithmic, tenant-agnostic penalty for high-degree hub
        nodes (e.g. "AI") so generic landmarks don't dominate every bridge.

        source_node_id (2026-08-03): accepts either the stable node_id UUID (preferred)
        or elementId (accepted for backward compatibility with existing callers). Prefer
        node_id — elementId is a Neo4j-internal identifier not guaranteed durable across
        a database restore or node recycling; node_id is the app-managed UUID meant for
        any reference that outlives a single request.

        min_anchors is accepted for MCP tool-schema backward compatibility but is a
        no-op — bridges are single weighted paths now, not anchor-count matches.

        limit defaults to domain_registry.BRIDGE_DEFAULT_LIMIT (env-var configurable) and
        is clamped to domain_registry.BRIDGE_MAX_LIMIT regardless of what's requested.

        target_node_name (2026-07-23): when the caller already knows a specific target
        (e.g. it's named literally in the user's question), pass it here — if resolved,
        it's guaranteed to appear in the results as an ADDITIONAL bridge beyond `limit`,
        regardless of where it would otherwise rank by path weight. Exact match preferred,
        CONTAINS fallback, restricted to nodes matching target_domain (a hint outside the
        requested domain is reported as not found rather than silently expanding scope).

        query_context (2026-07-23): free text — normally the user's original question — used
        two ways, both query-aware, neither ever fabricates a connection:
        (1) Ranking: hops into a node whose name/description literally matches a keyword
        extracted from this text get a weight discount (domain_registry.BRIDGE_RELEVANCE_DISCOUNT),
        so e.g. a question mentioning "governance" ranks a bridge through a "Governance" node
        above an equally-cheap bridge through an unrelated node. This part is still deliberately
        literal keyword matching, not embedding similarity — keeps every ranking decision
        traceable to an actual matched word (Invariant 11 grounding).
        (2) Candidate pool (2026-09-08, node-metadata-embedding-hybrid-retrieval-2026-09-04.md
        Phase 2): also embeds query_context and unions in any semantically-similar node already
        present in this call's traversed subgraph but excluded by the label match alone — this is
        what now lets a question about "AI ethics" find a bridge through a "Governance" node with
        zero literal overlap, previously the documented gap here. Still fully groundable: a
        semantically-widened candidate still needs a real Dijkstra-walked path to appear in
        results, exactly like any other candidate — this only changes which nodes are worth
        trying to reach, never what a found path is allowed to assert. Gated by
        domain_registry.ENABLE_SEMANTIC_CANDIDATE_SEARCH (default off).

        target_domains (2026-11-03, bridge-discovery-and-bento-panel-design-2026-11-03.md §1): a list
        of bridge-target domains and/or "auto" (every domain the source does not belong to). Takes
        precedence over target_domain. Any named domain (target_domain other than "all", or
        target_domains) uses the AP-29 rule: a shared-label target (Concept, Technology, Person, Topic,
        ReferenceLink) counts only if it is SYSTEM/PUBLIC or linked to a visible node with a label
        exclusive to that domain — so a document's own extracted Concepts no longer fill the slots.
        With several domains the limit is split evenly; unused slots go to the next-best paths.
        target_domain="all" keeps the broad label list (BRIDGE_ALL_DOMAINS_TARGET_LABELS) unchanged.

        Zero-write guarantee: nothing is persisted to Neo4j. All returned links are
        session-only virtual bridges rendered as gold dashed lines in the UI.
        """
        if not source_node_id and not source_node_name:
            return json.dumps({"error": "source_node_id or source_node_name is required"})

        from domain_registry import (
            BRIDGE_ALL_DOMAINS_TARGET_LABELS, BRIDGE_MAX_LIMIT, BRIDGE_NON_CONNECTOR_LABELS, BRIDGE_SHOW_MORE_STEP,
            get_bridge_label_string, get_bridge_limit,
        )
        limit = get_bridge_limit(limit)
        reported_limit = limit   # the limit the caller asked for; "Show more" builds on it
        relevance_keywords = self._extract_bridge_keywords(query_context)

        # Domain mode (named domains / "auto", AP-29 rule) vs the legacy "all" label list.
        requested_domains = list(target_domains) if target_domains else (
            [target_domain] if (target_domain or "all").lower() != "all" else None)
        target_domain_labels = set(BRIDGE_ALL_DOMAINS_TARGET_LABELS)
        bridge_labels = get_bridge_label_string()

        def _empty(summary: str, domains=None, search=None) -> str:
            return json.dumps({
                "nodes": [], "virtual_links": [], "bridge_summary": summary, "bridge_notes": [summary],
                "confidence_tier": "none",
                "target_domains": domains, "limit": reported_limit, "max_limit": BRIDGE_MAX_LIMIT,
                "show_more_step": BRIDGE_SHOW_MORE_STEP, "has_more": False, "search": search,
            })

        # Bridge discovery is a READ-ONLY operation on content already visible to the user
        # (they clicked the node in the graph, so it was already authorized at tenant level).
        # Re-applying full ownership check here blocks cross-user org content. Use tenant-level
        # read access for the source — any org member can initiate a bridge from tenant content.
        # S2-42: the source lookup uses the same rule as every other read. It was tenant-wide for
        # everyone (guests included), which could return the name of a node the caller can't see.
        sec_source_read = self._get_security_clause("source")

        try:
            # Step 1: Resolve the source node. Exact match preferred; CONTAINS fallback for a
            # paraphrased name (a bare exact-match lookup silently returns nothing if the LLM
            # doesn't pass the literal node name). Bridge-label nodes excluded so a fuzzy match
            # can't resolve to a Chunk/PreparatoryNote/etc. (AP-19).
            # Accepts both the stable node_id UUID (preferred — elementId is not guaranteed
            # durable across a Neo4j restore/recycle event, see
            # documents/architecture/node-context-inference-2026-08-03.md) and elementId (for
            # backward compatibility with existing callers that still pass it).
            source_query = f"""
            MATCH (source)
            WHERE NOT source:{bridge_labels}
              AND (source.node_id = $source_node_id
                   OR elementId(source) = $source_node_id
                   OR toLower(source.name) = toLower($source_node_name)
                   OR source.name CONTAINS $source_node_name)
              AND ({sec_source_read})
            RETURN elementId(source) AS source_eid, coalesce(source.name, source.title) AS source_name,
                   labels(source) AS source_labels, source.node_id AS source_node_ref,
                   source.description AS source_description,
                   CASE WHEN source.node_id = $source_node_id
                          OR elementId(source) = $source_node_id THEN 0
                        WHEN toLower(source.name) = toLower($source_node_name) THEN 1
                        ELSE 2 END AS match_rank
            ORDER BY match_rank ASC, size(coalesce(source.name, source.title, '')) ASC
            LIMIT 1
            """
            source_result = self._exec_query(
                source_query,
                **self._security_params(),
                source_node_id=source_node_id or "",
                source_node_name=source_node_name or "",
            )

            if not source_result.records:
                return _empty(f"No source node found matching '{source_node_name or source_node_id}'.")

            source_row = source_result.records[0]
            source_eid = source_row["source_eid"]
            source_name = source_row["source_name"]

            domains = None
            if requested_domains is not None:
                from domain_registry import resolve_bridge_target_domains
                domains = resolve_bridge_target_domains(requested_domains, source_row["source_labels"])
                if not domains:
                    return _empty(f"No bridge target domain available for {requested_domains}.", [])
                if domain_filter:
                    import math
                    wanted = {str(d).strip().lower() for d in domain_filter}
                    share = math.ceil(limit / len(domains))
                    domains = [d for d in domains if d in wanted]
                    if not domains:
                        out = json.loads(_empty("Not a bridge target domain for this node.", []))
                        out["skipped"] = True
                        return json.dumps(out)
                    limit = share * len(domains)   # this call's share; the response still reports reported_limit
                    if per_domain_limit:
                        limit = min(int(per_domain_limit), BRIDGE_MAX_LIMIT) * len(domains)

            # Step 2 (bridges v2, design 2026-11-09 §4.3): bounded search out from the source inside
            # Neo4j — never the whole graph. Security on every hop; bridge-label nodes never enter
            # (AP-19); hubs and SYSTEM/PUBLIC vocabulary end paths but are not walked through; every
            # relationship type is eligible except that a path may use at most one similarity link.
            import time
            from domain_registry import (BRIDGE_TIME_BUDGET_MS, classify_bridge_candidate)
            started = time.monotonic()
            source_labels = source_row["source_labels"] or []
            source_info = {
                "name": source_name, "type": source_labels[0] if source_labels else "Unknown",
                "labels": source_labels, "node_id": source_row["source_node_ref"],
                "description": source_row["source_description"] or "", "degree": 0,
                "tenant": None, "is_hub": False, "terminal": False,
            }

            def _enough(info: dict) -> bool:
                """Enough possible targets reached to stop at BRIDGE_MAX_HOPS (cheap, labels only)."""
                count = 0
                for nid, i in info.items():
                    if nid == source_eid:
                        continue
                    if domains is None:
                        hit = bool(target_domain_labels & set(i["labels"]))
                    else:
                        hit = any(classify_bridge_candidate(i["labels"], d) != "no" for d in domains)
                    count += hit
                return count > limit

            search = self._bounded_bridge_search(
                source_eid, source_info, _enough, started + BRIDGE_TIME_BUDGET_MS / 1000.0)
            node_info = search["node_info"]
            bridge_parent = search["parent"]

            # Label-matched targets: any node in the authorized subgraph whose labels intersect
            # the target domain, excluding the source itself (matches labels() in full, not just
            # the primary label, so dual-labeled nodes like Project+ThoughtLeadership still
            # qualify). This is the pool a target_node_name hint resolves against, BEFORE the
            # degree floor below — an explicit hint must resolve regardless of degree.
            # Domain mode assigns each candidate to the first selected domain it qualifies for
            # (target_domain_of); legacy "all" mode matches BRIDGE_ALL_DOMAINS_TARGET_LABELS.
            target_domain_of: dict = {}
            if domains is None:
                label_matched_targets = {
                    nid for nid, info in node_info.items()
                    if nid != source_eid and target_domain_labels & set(info["labels"])
                }
            else:
                target_domain_of = self._bridge_domain_candidates(node_info, source_eid, domains)
                label_matched_targets = set(target_domain_of)

            # Semantic widening (2026-09-08, Phase 2 of
            # node-metadata-embedding-hybrid-retrieval-2026-09-04.md) — union in nodes that are
            # semantically similar to query_context but didn't survive the label match above (e.g.
            # a Technology node when target_domain is "professional", which excludes Technology).
            # Deliberately intersected with node_info.keys() — _semantic_candidate_search searches
            # the entire tenant-authorized nodeMetadataIndex, most of which is NOT part of this
            # source's already-traversed subgraph (node_info/adjacency, built from the BFS edge
            # fetch above). Dijkstra can only ever find a path to a node already in that set;
            # anything outside it would silently never appear in results regardless of being added
            # here, so intersecting first avoids wasted candidates and keeps candidate_targets a
            # subset of what Dijkstra can actually evaluate. No new link-construction path: a node
            # that enters via this branch still has to be reached by Dijkstra through a real
            # relationship chain below, exactly like every other candidate — this only changes
            # which nodes are worth trying to path to, never what a found path is allowed to
            # assert. Gated by ENABLE_SEMANTIC_CANDIDATE_SEARCH inside _semantic_candidate_search
            # itself (default off) — returns {} when disabled, so this whole block is a no-op
            # until the flag is turned on.
            #
            # KNOWN, ACCEPTED LIMITATION (found live 2026-09-08, deliberately not "fixed" here —
            # see design doc §9): query_context is embedded whole. Real Q3-shaped questions are
            # inherently two-topic ("decision trace from X to Y"), and embedding a long, two-topic
            # sentence dilutes the resulting vector across both topics rather than matching either
            # one closely — measured live: a short, single-topic phrase ("AI ethics and governance
            # work") scored 0.75 similarity against the "Governance" node, but the realistic full
            # Q3 question mentioning both the source topic AND "zero-trust security architecture of
            # Cortex-Drive" scored only 0.33 against the same node — well under the 0.70 floor.
            # Extracting keywords first (_extract_bridge_keywords) does not meaningfully help
            # (0.35) since the keyword set still mixes both topics. This means semantic widening is
            # mechanically correct and safe but will often not fire for realistic Q3 phrasing —
            # accepted rather than solved here; a real fix (e.g. splitting the question into
            # source-clause/target-clause before embedding) is a separate, larger NLP problem that
            # would likely need its own LLM call, cutting against this codebase's deterministic-
            # over-fuzzy retrieval philosophy — not attempted in this pass.
            semantic_candidate_ids: set = set()
            if query_context:
                # allowed_labels=None here, deliberately — NOT target_domain_labels. The entire
                # point of this widening is to rescue node types a strict domain match excludes
                # (Technology/Concept, the cross-domain anchor types) when they're topically
                # justified; passing the same narrow label set that caused the exclusion would
                # defeat it before any candidate is even returned. Security is not weakened by
                # this — the node_info.keys() intersection below is the real gate: only nodes
                # already inside this source's security-clause-fetched subgraph survive, and that
                # fetch already enforced tenant authorization independent of domain-label scoping.
                semantic_hits = self._semantic_candidate_search(
                    query_context, allowed_labels=None, top_k=limit
                )
                # candidacy_source should mean "found ONLY via semantic search", not "also found
                # via it" — subtract nodes that were already label-matched before recording which
                # ids are semantic-only, otherwise a node reachable by both paths would be
                # mislabeled and undercut the field's own debugging purpose.
                semantic_candidate_ids = (set(semantic_hits.keys()) & node_info.keys()) - {source_eid} - label_matched_targets
                label_matched_targets |= semantic_candidate_ids

            domain_text = ", ".join(domains) if domains is not None else target_domain
            if not label_matched_targets:
                return _empty(f"No candidate nodes found in target domain '{domain_text}'.", domains)

            # Resolve an explicit target hint (2026-07-23), if given, against the already-fetched
            # node_info — no extra Cypher round trip needed. Restricted to label_matched_targets so
            # a hint outside target_domain can't silently widen scope. Exact match preferred,
            # CONTAINS fallback with shortest-name tiebreak, mirroring the source resolution above.
            must_include_id = None
            target_hint_unresolved = False
            if target_node_name:
                tnl = target_node_name.strip().lower()
                exact = [nid for nid in label_matched_targets if node_info[nid]["name"] and node_info[nid]["name"].lower() == tnl]
                if exact:
                    must_include_id = exact[0]
                else:
                    contains = [nid for nid in label_matched_targets if node_info[nid]["name"] and tnl in node_info[nid]["name"].lower()]
                    if contains:
                        contains.sort(key=lambda nid: len(node_info[nid]["name"]))
                        must_include_id = contains[0]
                if must_include_id is None:
                    target_hint_unresolved = True

            must_include = {must_include_id} if must_include_id else set()

            # Minimum-degree floor (2026-08-28) — excludes structurally-uninformative candidates
            # (e.g. degree-1 :Skill nodes) from the ORGANIC ranking pool only. A resolved
            # target_node_name hint is exempted (§8a's guarantee of inclusion must survive
            # regardless of degree) — see domain_registry.BRIDGE_MIN_CANDIDATE_DEGREE.
            from domain_registry import BRIDGE_MIN_CANDIDATE_DEGREE
            # Nodes already on screen are not offered as bridges (they may still connect a path).
            from domain_registry import CONTEXT_VISIBLE_IDS_MAX
            on_screen = {str(v) for v in (visible_node_ids or [])[:CONTEXT_VISIBLE_IDS_MAX]}
            if on_screen:
                label_matched_targets = {nid for nid in label_matched_targets
                                         if nid == must_include_id or node_info[nid].get("node_id") not in on_screen}
            candidate_targets = {
                nid for nid in label_matched_targets
                if nid == must_include_id or node_info[nid]["degree"] >= BRIDGE_MIN_CANDIDATE_DEGREE
            }

            if not candidate_targets:
                return _empty(f"No sufficiently-connected candidate nodes found in target domain '{domain_text}'.", domains)

            multi_domain = domains is not None and len(domains) > 1

            # Paths from the bounded search; a path that starts at the source's own author (a Person
            # reached by an own-work link: authored, held a role, contributed…) collapses into one "same author" line (P4).
            from schema_guard import OWN_WORK_RELATIONSHIPS
            paths: dict = {}
            same_author: list = []
            for tid in candidate_targets:
                if tid not in bridge_parent:
                    continue
                path, rels, uses_sim = self._bridge_path(bridge_parent, tid)
                first = node_info.get(path[1], {})
                if (rels[0] in OWN_WORK_RELATIONSHIPS and "Person" in first.get("labels", [])
                        and tid != must_include_id):
                    if first.get("name") and first["name"] not in same_author:
                        same_author.append(first["name"])
                    continue
                paths[tid] = (path, rels, uses_sim)
            found = self._rank_bridge_paths(paths, node_info)
            search_meta = {"hops": search["hops"], "partial": search["partial"],
                           "visited": search["visited"], "same_author": same_author,
                           "ms": round((time.monotonic() - started) * 1000)}

            if not found:
                if same_author:
                    summary = (f"'{source_name}' connects to other domains only through its own author or owner "
                               f"({', '.join(same_author)}), which is not shown as a bridge.")
                else:
                    summary = (f"No path found from '{source_name}' to any node in target domain '{domain_text}' "
                               f"within the authorized subgraph.")
                if search_meta["partial"]:
                    summary += " Partial result: the search stopped at its time limit."
                return _empty(summary, domains, search_meta)

            # Relevance tiering (2026-08-29) — pure path weight rewards structural proximity, not
            # topical relevance: a highly-connected source (e.g. a Person node) has many one-hop
            # neighbors that will always out-rank a real but farther/differently-matched topical
            # connection. Split organic candidates into "confirmed" (some node along the path
            # literally matches a query keyword, in name or description) vs "structural" (no
            # match), and rank confirmed-tier first — so topical relevance always wins a `limit`
            # slot over raw proximity, and structural-only candidates only fill leftover capacity.
            # Degrades to today's weight-only ranking when no query_context was supplied
            # (relevance_keywords empty): every candidate is "structural" by construction, so the
            # tiering split is a no-op and ranking falls back to pure weight, unchanged.
            from domain_registry import BRIDGE_HUB_DEGREE_THRESHOLD, BRIDGE_RELEVANCE_MIN_KEYWORD_MATCHES

            def _path_is_confirmed(path: list) -> bool:
                if not relevance_keywords:
                    return False
                # path[0] is always the source node (Dijkstra reconstruction walks target -> source
                # then reverses) — excluded here. Every path shares the same source, and a person's
                # own bio/description will trivially contain broad terms ("AI", their employer's
                # name) that would otherwise confirm every single candidate regardless of the
                # actual target, defeating the tiering entirely. Only the hops the path actually
                # traverses through/to should count as topical confirmation.
                #
                # Found live 2026-09-11: the same failure mode recurs when a generic hub node
                # (degree >= BRIDGE_HUB_DEGREE_THRESHOLD) appears as an *intermediate* hop rather
                # than the source — e.g. the graph's central Person node, connected to nearly every
                # project, whose own name matches a query keyword ("Sangeetha's AI governance
                # work...") on virtually any path regardless of that path's real topic. Excluded by
                # degree, not identity — generic, works for any hub, any name, no hardcoding.
                #
                # Also found live 2026-09-11, a second and separate problem: even with the hub
                # exclusion above, a single generic technical word (e.g. "architecture") shared
                # between the query and an unrelated node's own description was enough to confirm
                # a path on its own — common nouns coincidentally appear across many project
                # descriptions in a tech-heavy graph, regardless of true relevance. Fixed by
                # requiring BRIDGE_RELEVANCE_MIN_KEYWORD_MATCHES distinct keywords (not just one)
                # to match across the whole path before it counts as confirmed — degrades to the
                # old any-match behavior when the query itself only yields 1 keyword.
                required = max(1, min(BRIDGE_RELEVANCE_MIN_KEYWORD_MATCHES, len(relevance_keywords)))
                matched_keywords = set()
                for nid in path[1:]:
                    info = node_info.get(nid, {})
                    if info.get('degree', 0) >= BRIDGE_HUB_DEGREE_THRESHOLD:
                        continue
                    text = f"{info.get('name') or ''} {info.get('description') or ''}".lower()
                    for kw in relevance_keywords:
                        if kw not in matched_keywords and self._keyword_hit(text, {kw}):
                            matched_keywords.add(kw)
                            if len(matched_keywords) >= required:
                                return True
                return False

            # `found` is in the order Dijkstra reached each target (cheapest first).
            found_order = list(found.items())
            pool = found_order if multi_domain else found_order[:limit]
            organic = [(tid, data) for tid, data in pool if tid != must_include_id]
            organic_ids = {tid for tid, _ in organic}
            has_more = any(tid not in organic_ids for tid, _ in found_order if tid != must_include_id)
            confirmed_flags = {tid: _path_is_confirmed(data[1]) for tid, data in organic}
            confirmed_organic = sorted((it for it in organic if confirmed_flags[it[0]]), key=lambda kv: kv[1][0])
            structural_organic = sorted((it for it in organic if not confirmed_flags[it[0]]), key=lambda kv: kv[1][0])
            tiered = confirmed_organic + structural_organic

            def _select(items: list) -> list:
                if not multi_domain:
                    return items[:limit]
                return self._select_bridges_by_domain(items, target_domain_of, domains, limit)

            ranked_organic = _select(tiered)
            ranked_ids = {tid for tid, _ in ranked_organic}
            if multi_domain and len(ranked_organic) < len(organic):
                has_more = True
            # Structural candidates that pure weight order would have shown but topical
            # confirmation pushed out.
            weight_only_ids = {tid for tid, _ in _select(sorted(organic, key=lambda kv: kv[1][0]))}
            dropped_structural_count = len(
                {tid for tid in weight_only_ids if not confirmed_flags[tid]} - ranked_ids)

            # "Additional, on top of limit" — a resolved target hint is guaranteed a slot even if
            # it wouldn't otherwise make the top-`limit` cut, rather than bumping an organic result.
            # Always tier "confirmed" — it's either the LLM's explicit target hint or the resolved
            # answer, worth showing regardless of keyword overlap.
            extra_targets = [
                (must_include_id, found[must_include_id])
            ] if must_include_id and must_include_id in found and must_include_id not in ranked_ids else []
            ranked = ranked_organic + extra_targets
            confirmed_ids = {tid for tid, _ in confirmed_organic} | ({must_include_id} if must_include_id else set())

            nodes_by_id: dict = {}
            virtual_links = []

            # Bug found live 2026-09-15: the source node was never included in this method's own
            # `nodes` output (the loop below skipped it deliberately), while `virtual_links`
            # above unconditionally includes edges FROM the source for its direct 1-hop
            # "structural" context (e.g. Technology nodes via USES_TOOL). Any node reachable only
            # via such a direct source edge then had a link whose `source` endpoint never existed
            # in the graph's own node set — the frontend can't render an edge to a missing
            # endpoint, so those nodes appeared to float disconnected. This was previously masked
            # because the old Tier-7 prompt flow always called search_enterprise_graph first,
            # which incidentally merged the source node into the gateway's accumulated graph
            # before this tool ran. The deterministic enumerate_bridge_sources replacement
            # (2026-09-14) returns names only, never graph data, removing that incidental cover.
            # Fix: include the source node here too, tagged "confirmed" since it's definitionally
            # the anchor of whatever bridge was found — self-consistent regardless of what tool
            # ran before this one.
            source_info = node_info.get(source_eid, {})
            nodes_by_id[source_eid] = {
                "id": source_eid,
                "element_id": source_eid,
                "node_id": source_info.get("node_id"),
                "name": source_name,
                "type": source_info.get("type", "Unknown"),
                "has_federated_bridge": True,
                "relevance_tier": "confirmed",
            }

            for target_eid, (weight, path, rels) in ranked:
                rel_chain = " → ".join(rels)
                tier = "confirmed" if target_eid in confirmed_ids else "structural"

                # Every hop becomes one VIRTUAL_BRIDGE link, labeled with the real relationship
                # traversed — more groundable (Invariant 11) than the old "Shared: <anchor>"
                # label, since it exposes the actual relationship chain rather than an inferred
                # shared-concept grouping. Tagged with the target's relevance_tier (2026-08-29) so
                # the frontend can protect confirmed-tier bridge results from generic type-based
                # grouping without needing to know anything about the node's type.
                for i in range(len(path) - 1):
                    virtual_links.append({
                        "source": path[i],
                        "target": path[i + 1],
                        "type": "VIRTUAL_BRIDGE",
                        "discovery_reason": f"via {rels[i]}",
                        "relevance_tier": tier,
                    })

                for node_id in path:
                    # source_eid is pre-populated above; this also naturally skips it.
                    if node_id in nodes_by_id:
                        continue
                    info = node_info[node_id]
                    entry = {
                        "id": node_id,
                        "element_id": node_id,
                        "node_id": info["node_id"],
                        "name": info["name"],
                        "type": info["type"],
                        "has_federated_bridge": True,
                        "relevance_tier": tier,
                    }
                    if node_id == target_eid:
                        if target_domain_of.get(target_eid):
                            from domain_registry import get_domain_display_name
                            entry["bridge_domain"] = target_domain_of[target_eid]
                            entry["bridge_domain_name"] = get_domain_display_name(target_domain_of[target_eid])
                        entry.update({
                            "description": info["description"],
                            "is_bento_eligible": True,
                            "bridge_reason": f"Connected via: {rel_chain}",
                            # Transparency/debugging only, not grounding-relevant — see the
                            # semantic-widening block above. Never affects relevance_tier, which
                            # is independently re-evaluated from the resolved path either way.
                            "candidacy_source": "semantic_widening" if target_eid in semantic_candidate_ids else "label_match",
                        })
                        # Flags for whoever writes the answer or draws the graph (2026-11-13), so neither keeps its own
                        # type list: a grouping section may end a bridge but explains nothing ("filed under …"); the
                        # target the caller asked for is shown even when its path runs through the author.
                        if set(info.get("labels", [])) & set(BRIDGE_NON_CONNECTOR_LABELS):
                            entry["is_grouping"] = True
                        if target_eid == must_include_id:
                            entry["requested_target"] = True
                    else:
                        entry.update({
                            "is_bridge": True,
                            "is_bento_eligible": False,
                        })
                    nodes_by_id[node_id] = entry

            # Confidence: short, low-hub-penalty paths are "explicit"; longer or hub-heavy paths
            # are "taxonomy_expanded". Kept as the same three enum values for UX compatibility —
            # semantics now reflect path quality rather than IS_A/SUB_TOPIC_OF expansion (no
            # downstream gateway/UI code branches on this value beyond passing it through).
            # Bridges v2: weights are rank positions now, so the tier is judged on the best path itself —
            # explicit = at most 2 hops, no similarity link, no hub connector.
            from schema_guard import SIMILARITY_RELATIONSHIPS as _SIM
            best_tid = ranked[0][0]
            _, best_path, best_rels = found[best_tid]
            explicit = (len(best_rels) <= 2 and not any(r in _SIM for r in best_rels)
                        and not any(node_info.get(c, {}).get("is_hub") for c in best_path[1:-1]))
            confidence_tier = "explicit" if explicit else "taxonomy_expanded"

            from domain_registry import BRIDGE_SUMMARY_MAX_CLAUSES, get_domain_display_name

            def _clause(target_eid, rels, suffix=""):
                return f"{source_name} → {node_info[target_eid]['name']} via {' → '.join(rels)}{suffix}"

            # Multi-domain: every chosen domain that found a bridge gets its share of the clause cap
            # (same split as the bridges themselves), so one busy domain can't hide the others.
            shown = (self._select_bridges_by_domain(ranked_organic, target_domain_of, domains, BRIDGE_SUMMARY_MAX_CLAUSES)
                     if multi_domain else ranked_organic[:BRIDGE_SUMMARY_MAX_CLAUSES])
            if multi_domain:
                groups = []
                for d in domains:
                    clauses = [_clause(t, rels) for t, (_, _, rels) in shown if target_domain_of.get(t) == d]
                    if clauses:
                        groups.append(f"{get_domain_display_name(d)}: " + "; ".join(clauses))
                other = [_clause(t, rels) for t, (_, _, rels) in shown if target_domain_of.get(t) not in domains]
                if other:
                    groups.append("Other: " + "; ".join(other))
                bridge_clauses = [". ".join(groups)] if groups else []
            else:
                bridge_clauses = [_clause(t, rels) for t, (_, _, rels) in shown]
            bridge_clauses += [
                _clause(target_eid, rels, " (explicitly requested)")
                for target_eid, (weight, path, rels) in extra_targets
            ]
            # Notes about the search itself, as data (2026-11-13): the gateway writes bridge answers by code and shows
            # these verbatim; bridge_summary keeps carrying them for its other readers.
            bridge_notes = []
            if same_author:
                bridge_notes.append(f"Paths through its own author or owner ({', '.join(same_author)}) are not "
                                    f"counted as bridges.")
            if search_meta["partial"]:
                bridge_notes.append("Partial result: the search stopped at its time limit.")
            if target_hint_unresolved:
                bridge_notes.append(f"Note: requested target '{target_node_name}' was not found in domain '{target_domain}'.")
            if dropped_structural_count > 0:
                bridge_notes.append(
                    f"{dropped_structural_count} additional structurally-close candidate(s) were "
                    f"found but excluded as topically unconfirmed against the query."
                )
            bridge_summary = " ".join([f"Found {len(ranked)} cross-domain bridge(s). " + "; ".join(bridge_clauses) + "."]
                                      + bridge_notes)

            return json.dumps({
                "nodes": list(nodes_by_id.values()),
                "virtual_links": virtual_links,
                "bridge_summary": bridge_summary,
                "bridge_notes": bridge_notes,
                "confidence_tier": confidence_tier,
                "target_domains": domains,
                "limit": reported_limit,
                "max_limit": BRIDGE_MAX_LIMIT,
                "show_more_step": BRIDGE_SHOW_MORE_STEP,
                "has_more": has_more,
                # Bridges v2: hops searched, stopped on the time budget (partial), nodes reached, and
                # authors whose paths were collapsed into one "same author" line (design §4.3).
                "search": search_meta,
            }, indent=2)

        except Exception as e:
            import traceback
            traceback.print_exc()
            return tool_error_json(e)

    def _bridge_bfs_layer(self, frontier: list, seen: list) -> list:
        """One hop of the bounded bridge search (design 2026-11-09 §4.3): every neighbour of the frontier
        nodes that the caller may see (security on every hop), not yet reached, at most
        BRIDGE_NEIGHBOURS_PER_NODE_MAX per node; a path that already used a similarity link may not use
        another. Returns each neighbour with its structural visible degree, counted only up to
        BRIDGE_HUB_DEGREE_THRESHOLD + 1 (a node with 5,000 links costs the same as one with 26).
        Consumption links (listening, subscribing, learning from) are never walked: "X listened to an episode" explains
        no connection (validation 2026-11-12, 6.1/6.3: Apache Iceberg → … → the owner via LISTENS_TO_EPISODE)."""
        from domain_registry import (BRIDGE_HUB_DEGREE_THRESHOLD, BRIDGE_NEIGHBOURS_PER_NODE_MAX,
                                     get_bridge_label_string)
        from schema_guard import CONSUMPTION_RELATIONSHIPS, SIMILARITY_RELATIONSHIPS
        bridge_labels = get_bridge_label_string()
        query = f"""
        UNWIND $frontier AS f
        MATCH (a) WHERE elementId(a) = f.id
        CALL (a, f) {{
            MATCH (a)-[r]-(b)
            WHERE NOT b:{bridge_labels} AND ({self._get_security_clause("b")})
              AND NOT elementId(b) IN $seen
              AND NOT type(r) IN $consumption_types
              AND (NOT f.sim_used OR NOT type(r) IN $similarity_types)
            RETURN r, b LIMIT $per_node
        }}
        WITH f, r, b
        CALL (b) {{
            MATCH (b)-[r2]-(x)
            WHERE NOT type(r2) IN $similarity_types AND NOT x:{bridge_labels} AND ({self._get_security_clause("x")})
            WITH x LIMIT $degree_cap
            RETURN count(x) AS sdeg
        }}
        RETURN f.id AS parent, elementId(b) AS id, type(r) AS rel, type(r) IN $similarity_types AS is_sim,
               labels(b) AS labels, coalesce(b.name, b.title) AS name, b.node_id AS node_id,
               b.description AS description, b.tenant_id AS tenant, sdeg
        """
        result = self._exec_query(
            query, **self._security_params(), frontier=frontier, seen=seen,
            similarity_types=SIMILARITY_RELATIONSHIPS, consumption_types=CONSUMPTION_RELATIONSHIPS,
            per_node=BRIDGE_NEIGHBOURS_PER_NODE_MAX, degree_cap=BRIDGE_HUB_DEGREE_THRESHOLD + 1,
        )
        return [dict(r) for r in result.records]

    def _bounded_bridge_search(self, source_eid: str, source_info: dict, enough, deadline: float) -> dict:
        """Bridges v2 search (design 2026-11-09 §4.3): walk out from the source one hop at a time inside
        Neo4j. A hub (structural visible degree above BRIDGE_HUB_DEGREE_THRESHOLD) may be an endpoint
        or the last connector, never walked through; SYSTEM/PUBLIC vocabulary is an endpoint only; the
        source is always expanded. Stops at
        BRIDGE_MAX_HOPS, or one hop later (BRIDGE_DEEPENING_MAX_HOPS) when `enough(node_info)` is false,
        or at the time budget (`partial`). Read-only (Invariant 5).

        Returns {"node_info", "parent": {id: (parent_id, rel, path_uses_similarity, hops)}, "hops",
        "partial", "visited"}. Within one hop a node reached by a stated relationship is preferred to one
        reached by a similarity link."""
        import time
        from domain_registry import (BRIDGE_DEEPENING_MAX_HOPS, BRIDGE_FRONTIER_MAX,
                                     BRIDGE_HUB_DEGREE_THRESHOLD, BRIDGE_MAX_HOPS)
        from domain_registry import BRIDGE_NON_CONNECTOR_LABELS
        from schema_guard import SEED_BUILTIN_VOCABULARY_LABELS
        vocab = set(SEED_BUILTIN_VOCABULARY_LABELS)
        non_connector = set(BRIDGE_NON_CONNECTOR_LABELS)
        global_tiers = {"SYSTEM", "PUBLIC"}

        node_info = {source_eid: source_info}
        parent: dict = {}
        frontier = [{"id": source_eid, "sim_used": False, "last": False}]
        hops, partial = 0, False
        while frontier:
            if hops >= 1 and time.monotonic() > deadline:   # the first hop always runs
                partial = True
                break
            if hops >= BRIDGE_MAX_HOPS and (hops >= BRIDGE_DEEPENING_MAX_HOPS or enough(node_info)):
                break
            hops += 1
            sim_used_of = {f["id"]: f["sim_used"] for f in frontier}
            last_of = {f["id"]: f["last"] for f in frontier}
            rows = self._bridge_bfs_layer(frontier, list(node_info))
            reached: dict = {}
            for r in rows:
                path_sim = sim_used_of.get(r["parent"], False) or r["is_sim"]
                best = reached.get(r["id"])
                if best is None or (best[2] and not path_sim):   # prefer a stated-fact path
                    reached[r["id"]] = (r["parent"], r["rel"], path_sim, r)
            next_frontier = []
            for nid, (pid, rel, path_sim, r) in reached.items():
                labels = r["labels"] or []
                node_info[nid] = {
                    "name": r["name"], "type": labels[0] if labels else "Unknown", "labels": labels,
                    "node_id": r["node_id"], "description": r["description"] or "", "degree": r["sdeg"] or 0,
                    "tenant": r["tenant"],
                }
                parent[nid] = (pid, rel, path_sim, hops)
                is_hub = (r["sdeg"] or 0) > BRIDGE_HUB_DEGREE_THRESHOLD
                is_vocab = r["tenant"] in global_tiers and bool(set(labels) & vocab)
                is_grouper = bool(set(labels) & non_connector)
                node_info[nid]["is_hub"] = is_hub
                node_info[nid]["terminal"] = is_vocab or is_grouper
                # Reached through a hub: an endpoint only. Vocabulary: an endpoint only (never scan
                # every organization's links). Structural grouper (portfolio section): an endpoint only.
                # Hub: may be the last connector (one more step, endpoints only), never walked through.
                if last_of.get(pid) or is_vocab or is_grouper:
                    continue
                next_frontier.append((r["sdeg"] or 0, {"id": nid, "sim_used": path_sim, "last": is_hub}))
            # Bound each hop: least-connected nodes first (the most specific connectors).
            next_frontier.sort(key=lambda x: x[0])
            frontier = [f for _, f in next_frontier[:BRIDGE_FRONTIER_MAX]]
        return {"node_info": node_info, "parent": parent, "hops": hops, "partial": partial,
                "visited": len(node_info)}

    @staticmethod
    def _bridge_path(parent: dict, target: str) -> tuple:
        """(path node ids source→target, relationship types, uses a similarity link) from parent pointers."""
        path, rels, cur = [target], [], target
        uses_sim = parent[target][2]
        while cur in parent:
            pid, rel, _, _ = parent[cur]
            path.append(pid)
            rels.append(rel)
            cur = pid
        return path[::-1], rels[::-1], uses_sim

    @staticmethod
    def _rank_bridge_paths(paths: dict, node_info: dict) -> dict:
        """Bridges v2 ranking (design §4.3): score = endpoint specificity × mean connector specificity ×
        BRIDGE_LENGTH_DECAY^(hops-1) × BRIDGE_SIMILARITY_PENALTY (if a similarity link is used) ×
        BRIDGE_HUB_CONNECTOR_PENALTY (if a connector is a hub), with
        specificity = 1 / log(2 + structural visible degree). Then greedy diversification: a bridge whose
        connectors were already used by a better one moves behind every bridge with fresh connectors.
        `paths` = {target: (path, rels, uses_sim)}. Returns {target: (weight, path, rels)} in rank order,
        weight ascending (lower = better, as the selection code expects)."""
        import math
        from domain_registry import BRIDGE_HUB_CONNECTOR_PENALTY, BRIDGE_LENGTH_DECAY, BRIDGE_SIMILARITY_PENALTY

        def spec(nid):
            return 1.0 / math.log(2 + (node_info.get(nid, {}).get("degree") or 0))

        scored = []
        for tid, (path, rels, uses_sim) in paths.items():
            connectors = path[1:-1]
            conn = sum(spec(c) for c in connectors) / len(connectors) if connectors else 1.0
            score = spec(tid) * conn * (BRIDGE_LENGTH_DECAY ** (len(rels) - 1))
            if uses_sim:
                score *= BRIDGE_SIMILARITY_PENALTY
            if any(node_info.get(c, {}).get("is_hub") for c in connectors):
                score *= BRIDGE_HUB_CONNECTOR_PENALTY
            scored.append((score, tid, path, rels))
        scored.sort(key=lambda s: -s[0])
        fresh, repeated, used = [], [], set()
        for item in scored:
            connectors = set(item[2][1:-1])
            (repeated if connectors & used else fresh).append(item)
            used |= connectors
        ordered = fresh + repeated
        return {tid: (rank + 1 - score, path, rels) for rank, (score, tid, path, rels) in enumerate(ordered)}

    def _bridge_domain_candidates(self, node_info: dict, source_eid: str, domains: list) -> dict:
        """AP-29 (bridge variant, domain_registry.classify_bridge_candidate): {element_id: domain} for
        every node in node_info that qualifies as a target in one of `domains` (first match in
        `domains` order wins). Shared-label nodes need a visible neighbour other than the source with
        a label exclusive to the domain, checked in one query per domain."""
        from domain_registry import classify_bridge_candidate, get_exclusive_labels

        assigned: dict = {}
        needs_provenance = {d: [] for d in domains}
        for nid, info in node_info.items():
            if nid == source_eid:
                continue
            for d in domains:
                verdict = classify_bridge_candidate(info["labels"], d)
                if verdict == "yes":
                    assigned[nid] = d
                    break
                if verdict == "provenance":
                    needs_provenance[d].append(nid)

        sec_prov = self._get_security_clause("prov")
        for d in domains:
            pending = [nid for nid in needs_provenance[d] if nid not in assigned]
            exclusive = get_exclusive_labels(d)
            if not pending or not exclusive:
                continue
            result = self._exec_query(
                f"""
                UNWIND $candidate_ids AS cid
                MATCH (n) WHERE elementId(n) = cid
                  AND EXISTS {{ MATCH (n)--(prov)
                                WHERE elementId(prov) <> $source_eid
                                  AND any(l IN labels(prov) WHERE l IN $exclusive_labels)
                                  AND ({sec_prov}) }}
                RETURN cid
                """,
                **self._security_params(),
                candidate_ids=pending,
                exclusive_labels=exclusive,
                source_eid=source_eid,
            )
            for rec in result.records:
                assigned.setdefault(rec["cid"], d)
        return assigned

    @staticmethod
    def _select_bridges_by_domain(items: list, domain_of: dict, domains: list, limit: int) -> list:
        """Pick up to `limit` bridges from `items` (already in ranking order): each domain first gets
        its best one (so no domain that found something is hidden, even when there are more domains
        than slots allow), then up to ceil(limit / len(domains)) slots, then unused slots go to the
        best remaining items. Returned in the original ranking order."""
        import math
        quota = math.ceil(limit / len(domains))
        per_domain: dict = {}
        chosen: list = []
        chosen_ids: set = set()
        for cap in (1, quota):
            for tid, data in items:
                if len(chosen) >= limit:
                    break
                d = domain_of.get(tid)
                if tid not in chosen_ids and d in domains and per_domain.get(d, 0) < cap:
                    per_domain[d] = per_domain.get(d, 0) + 1
                    chosen.append((tid, data))
                    chosen_ids.add(tid)
        for tid, data in items:
            if len(chosen) >= limit:
                break
            if tid not in chosen_ids:
                chosen.append((tid, data))
                chosen_ids.add(tid)
        order = {tid: i for i, (tid, _) in enumerate(items)}
        return sorted(chosen, key=lambda kv: order[kv[0]])

    def bridges_between(self, pairs: list) -> str:
        """Pair search (cross-domain design 2026-11-09 §4.2 step 3): for each [from_node_id, to_node_id], the shortest
        visible path of at most BRIDGE_PAIR_MAX_HOPS between the two known nodes. Every node on the path passes the
        caller's security clause (inline, on every hop); no bridge-label node; no portfolio section or hub in the
        middle; at most one similarity link. Shared vocabulary may be in the middle ("episode X and project Y meet at
        Technology Z") because both ends are known. Hubs (a degree count, which Neo4j cannot evaluate inside the
        path search) are checked on up to BRIDGE_PAIR_CANDIDATES shortest candidates per pair; a hub or section found in the
        middle is excluded inside the search for the next round (at most BRIDGE_PAIR_ROUNDS). Read-only
        (Invariant 5): returns session-only VIRTUAL_BRIDGE links. At most BRIDGE_PAIR_MAX_PAIRS pairs."""
        from domain_registry import (BRIDGE_HUB_DEGREE_THRESHOLD, BRIDGE_NON_CONNECTOR_LABELS, BRIDGE_PAIR_CANDIDATES,
                                     BRIDGE_PAIR_MAX_HOPS, BRIDGE_PAIR_MAX_PAIRS, BRIDGE_PAIR_ROUNDS,
                                     get_bridge_label_string)
        from schema_guard import SIMILARITY_RELATIONSHIPS
        clean = [[str(p[0]), str(p[1])] for p in (pairs or [])
                 if isinstance(p, (list, tuple)) and len(p) == 2 and p[0] and p[1] and p[0] != p[1]][:BRIDGE_PAIR_MAX_PAIRS]
        empty = json.dumps({"bridges": [], "nodes": [], "virtual_links": []})
        if not clean:
            return empty
        bridge_labels = get_bridge_label_string()
        non_connector = "|".join(BRIDGE_NON_CONNECTOR_LABELS)
        query = f"""
        UNWIND $pairs AS pr
        MATCH (a {{node_id: pr[0]}}), (b {{node_id: pr[1]}})
        WHERE ({self._get_security_clause("a")}) AND ({self._get_security_clause("b")})
        MATCH p = SHORTEST {int(BRIDGE_PAIR_CANDIDATES)} (a) (()-[r]-(n)
                    WHERE ({self._get_security_clause("n")}) AND NOT n:{bridge_labels}
                      AND (n = b OR NOT elementId(n) IN $blocked)
                  ){{1,{int(BRIDGE_PAIR_MAX_HOPS)}}} (b)
        RETURN pr AS pair,
               [x IN nodes(p) | {{id: elementId(x), element_id: elementId(x), node_id: x.node_id,
                                  name: coalesce(x.name, x.title), type: labels(x)[0], labels: labels(x)}}] AS path_nodes,
               [x IN relationships(p) | type(x)] AS rels
        """
        groupers = set(BRIDGE_NON_CONNECTOR_LABELS)
        degree: dict = {}
        blocked: set = set()      # hubs / sections found in the middle of a candidate: excluded in the next round
        chosen: dict = {}
        todo = clean
        for _ in range(BRIDGE_PAIR_ROUNDS):
            result = self._exec_query(query, **self._security_params(), pairs=todo, blocked=sorted(blocked))
            candidates = [(tuple(r["pair"]), r["path_nodes"], r["rels"]) for r in result.records]
            unknown = sorted({n["id"] for _, path, _ in candidates for n in path[1:-1]} - degree.keys())
            if unknown:
                rows = self._exec_query(
                    f"""UNWIND $ids AS id MATCH (n) WHERE elementId(n) = id
                        CALL (n) {{ MATCH (n)-[r]-(x) WHERE NOT type(r) IN $sim AND NOT x:{bridge_labels}
                                   WITH x LIMIT $cap RETURN count(x) AS d }}
                        RETURN id, d""",
                    ids=unknown, sim=SIMILARITY_RELATIONSHIPS, cap=BRIDGE_HUB_DEGREE_THRESHOLD + 1).records
                degree.update({r["id"]: r["d"] for r in rows})
            for pair, path, rels in candidates:   # each pair's candidates arrive shortest first
                if pair in chosen:
                    continue
                bad = [n["id"] for n in path[1:-1]
                       if degree.get(n["id"], 0) > BRIDGE_HUB_DEGREE_THRESHOLD or set(n["labels"]) & groupers]
                if bad:
                    blocked.update(bad)
                    continue
                if sum(r in SIMILARITY_RELATIONSHIPS for r in rels) > 1:
                    continue
                chosen[pair] = (path, rels)
            todo = [p for p in clean if tuple(p) not in chosen]
            if not todo:
                break
        bridges, nodes, links, seen = [], {}, [], set()
        for path, rels in chosen.values():
            for n in path:
                entry = {k: v for k, v in n.items() if k != "labels"}
                nodes.setdefault(n["id"], {**entry, "has_federated_bridge": True})
            for k in range(len(path) - 1):
                key = (path[k]["id"], path[k + 1]["id"])
                if key not in seen:
                    seen.add(key)
                    links.append({"source": path[k]["id"], "target": path[k + 1]["id"], "type": "VIRTUAL_BRIDGE",
                                  "discovery_reason": f"via {rels[k]}"})
            bridges.append({"from": path[0]["name"], "to": path[-1]["name"], "via": [n["name"] for n in path[1:-1]],
                            "rels": rels, "hops": len(rels)})
        return json.dumps({"bridges": bridges, "nodes": list(nodes.values()), "virtual_links": links})

    def overview(self) -> dict:
        """§4.5 open discovery (design 2026-11-09): an overview of what the caller can see — recently added or refreshed
        sources, the newest episodes, how many items each domain holds and its top topics. Every node passes the
        caller's security clause; counts are of visible nodes only (never reveals what the caller cannot open)."""
        import re
        from domain_registry import (COVERAGE_TOPIC_LABELS, OVERVIEW_NON_ITEM_LABELS, OVERVIEW_RECENT_MAX,
                                     OVERVIEW_TOPICS_PER_DOMAIN, get_bridge_target_domains, get_exclusive_labels)
        sec = self._get_security_clause("n")
        recent = [dict(r) for r in self._exec_query(
            f"""MATCH (n:WebsiteSource|DocumentSource) WHERE ({sec}) AND n.last_synced_at IS NOT NULL
                RETURN coalesce(n.name, n.title) AS title, labels(n)[0] AS type, toString(n.last_synced_at) AS date
                ORDER BY n.last_synced_at DESC LIMIT $k""", **self._security_params(), k=OVERVIEW_RECENT_MAX).records]
        episodes = [dict(r) for r in self._exec_query(
            f"""MATCH (n:Episode) WHERE ({sec}) AND coalesce(n.published_date, n.aired_date) IS NOT NULL
                RETURN coalesce(n.name, n.title) AS title, toString(coalesce(n.published_date, n.aired_date)) AS date
                ORDER BY coalesce(n.published_date, n.aired_date) DESC LIMIT $k""",
            **self._security_params(), k=OVERVIEW_RECENT_MAX).records]
        topic_labels = "|".join(COVERAGE_TOPIC_LABELS)
        domains = []
        for d in get_bridge_target_domains():
            labels = [l for l in get_exclusive_labels(d)
                      if l not in OVERVIEW_NON_ITEM_LABELS and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", l)]
            if not labels:
                continue
            label_str = "|".join(labels)
            count = self._exec_query(f"MATCH (n:{label_str}) WHERE ({sec}) RETURN count(n) AS c",
                                     **self._security_params()).records[0]["c"]
            if not count:
                continue
            topics = [r["name"] for r in self._exec_query(
                f"""MATCH (n:{label_str})--(t:{topic_labels}) WHERE ({sec}) AND ({self._get_security_clause("t")})
                    RETURN t.name AS name, count(DISTINCT n) AS c ORDER BY c DESC, name LIMIT $k""",
                **self._security_params(), k=OVERVIEW_TOPICS_PER_DOMAIN).records]
            domains.append({"domain": d, "items": count, "top_topics": topics})
        return {"recent_sources": recent, "recent_episodes": episodes, "domains": domains}

    def domain_coverage(self, terms: list, domains: Optional[list] = None) -> dict:
        """Routing v2 coverage check (cross-domain discovery design 2026-11-09 §4.1 rule 3): for each content
        domain, does the caller see anything on these terms? A domain covers a term when a visible node with a
        label exclusive to that domain mentions it (name, title, description or text) or links directly to a
        visible Technology/Concept/Topic whose name contains it ("zero trust" → "Zero Trust Architecture"). One `LIMIT 1` query per domain, security clause on every
        node (never reveals what the caller cannot open). Matching is case-insensitive, whole words, and tolerant
        of a plural "s". Text is scanned per domain (fine at today's size; a full-text index is the scale path). Returns {domain: bool} for the enabled bridge-target domains (or the given ones)."""
        import re
        from domain_registry import COVERAGE_TOPIC_LABELS, get_bridge_target_domains, get_exclusive_labels
        variants = set()
        for t in terms or []:
            t = str(t).strip().lower()
            if len(t) < 2:
                continue
            variants |= {t, t[:-1] if t.endswith("s") else t + "s"}
        domains = [d for d in (domains or get_bridge_target_domains()) if d in get_bridge_target_domains()]
        coverage = {d: False for d in domains}
        if not variants:
            return coverage
        topic_labels = "|".join(COVERAGE_TOPIC_LABELS)
        # Whole words only: "bert" must not match "Robert" (case-insensitive, across lines).
        patterns = [f"(?is).*\\b{re.escape(v)}\\b.*" for v in sorted(variants)]
        for d in domains:
            labels = [l for l in get_exclusive_labels(d) if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", l)]
            if not labels:
                continue
            result = self._exec_query(
                f"""
                MATCH (n:{'|'.join(labels)})
                WHERE ({self._get_security_clause("n")})
                  AND (any(p IN $patterns WHERE coalesce(n.name, n.title, '') =~ p
                                              OR coalesce(n.description, '') =~ p
                                              OR coalesce(n.text, '') =~ p)
                       OR EXISTS {{ MATCH (n)--(t:{topic_labels})
                                    WHERE any(p IN $patterns WHERE coalesce(t.name, '') =~ p)
                                      AND ({self._get_security_clause("t")}) }})
                RETURN 1 AS hit LIMIT 1
                """,
                **self._security_params(), patterns=patterns)
            coverage[d] = bool(result.records)
        return coverage

    def list_bridge_domains(self) -> str:
        """Bridge-target domains for the Bento panel's domain chips (design 2026-11-03 §1.2): id,
        display name, and whether the caller can see any node in the domain (yes/no, not counts)."""
        import re
        from domain_registry import (
            BRIDGE_AUTO_DOMAINS, BRIDGE_DEFAULT_LIMIT, BRIDGE_MAX_LIMIT, BRIDGE_SHOW_MORE_STEP,
            get_bridge_target_domains, get_domain_display_name, get_exclusive_labels,
        )
        sec = self._get_security_clause("n")
        domains = []
        for d in get_bridge_target_domains():
            labels = [l for l in get_exclusive_labels(d) if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", l)]
            has_visible = False
            if labels:
                result = self._exec_query(
                    f"MATCH (n:{'|'.join(labels)}) WHERE {sec} RETURN 1 AS hit LIMIT 1",
                    **self._security_params(),
                )
                has_visible = bool(result.records)
            domains.append({"id": d, "display_name": get_domain_display_name(d), "has_visible_content": has_visible})
        return json.dumps({
            "auto": BRIDGE_AUTO_DOMAINS,
            "domains": domains,
            "default_limit": BRIDGE_DEFAULT_LIMIT,
            "max_limit": BRIDGE_MAX_LIMIT,
            "show_more_step": BRIDGE_SHOW_MORE_STEP,
        })

    # Domain-specific additions to a plain English stopword list for _extract_bridge_keywords —
    # words that show up in nearly every Q3-style question ("decision trace", "how did X
    # influence Y") and would otherwise match too broadly to carry any relevance signal.
    # Shared by both connect_knowledge_on_demand and infer_context_on_demand's query-aware
    # ranking (2026-08-03) — both rank hops/neighbors by literal keyword match, so one
    # stopword list serves both rather than duplicating it.
    _BRIDGE_QUERY_STOPWORDS = frozenset({
        "the", "a", "an", "of", "to", "and", "or", "is", "are", "was", "were", "did", "does",
        "do", "what", "how", "why", "when", "where", "who", "which", "this", "that", "these",
        "those", "in", "on", "at", "for", "with", "from", "by", "as", "it", "its", "be", "been",
        "has", "have", "had", "will", "would", "could", "should", "can", "may", "might",
        "trace", "work", "decision", "eventually", "influence", "influenced", "shape", "shaped",
    })

    @classmethod
    def _extract_bridge_keywords(cls, query_context: Optional[str]) -> set:
        """Lowercase word-level keywords from a free-text query — shared query-aware ranking
        helper for connect_knowledge_on_demand and infer_context_on_demand. Literal matching
        only (no stemming/embeddings) — see the query_context docstring on
        connect_knowledge_on_demand for why."""
        if not query_context:
            return set()
        words = re.findall(r"[a-zA-Z]{2,}", query_context.lower())
        return {w for w in words if w not in cls._BRIDGE_QUERY_STOPWORDS}

    @staticmethod
    def _keyword_hit(text: str, keywords: set) -> bool:
        """Word-boundary keyword match — NOT plain substring containment (2026-08-29).

        Short/common keywords like "ai" are legitimate and meaningful against short node
        `name` fields, but a naive `kw in text` check catastrophically over-matches once `text`
        includes full-sentence `description` prose: "ai" is a substring of "explAIn", "domAIn",
        "certAIn", "maintAIn", etc., so almost any paragraph of English text would spuriously
        "confirm" against it. \\b-anchored regex requires the keyword to appear as a whole word
        (case-insensitive, already-lowercased input assumed), which is what "literal keyword
        match" was always supposed to mean here — the substring form only got away with it while
        the check was scoped to short, curated names.
        """
        if not text or not keywords:
            return False
        return any(re.search(rf"\b{re.escape(kw)}\b", text) for kw in keywords)

    def _resolve_context_node(self, node_id: Optional[str], node_name: Optional[str]) -> Optional[dict]:
        """Resolve a single node for infer_context_on_demand. Accepts both n.node_id (UUID,
        as used by get_node_details) and elementId (as used by connect_knowledge_on_demand) —
        existing callers disagree on which one they pass, so this accepts either.

        Empty-string guards on $node_id/$node_name are deliberate: `n.name CONTAINS ""` is
        true for every node in Cypher, so an unguarded CONTAINS clause with an absent param
        would match arbitrarily. connect_knowledge_on_demand's source-resolution query has
        this same latent issue and only survives it via match_rank ordering rescuing the
        exact hit — guarded explicitly here instead of relying on that.
        """
        from domain_registry import get_bridge_label_string
        bridge_labels = get_bridge_label_string()
        sec_n = self._get_security_clause("n")
        sec_m = self._get_security_clause("m")

        query = f"""
        MATCH (n)
        WHERE NOT n:{bridge_labels}
          AND (
                ($node_id <> "" AND {self._id_pred('n', node_id, 'node_id')})
             OR ($node_name <> "" AND toLower(n.name) = toLower($node_name))
             OR ($node_name <> "" AND n.name CONTAINS $node_name)
          )
          AND ({sec_n})
        RETURN elementId(n) AS element_id,
               n.node_id AS node_id,
               n.name AS name,
               labels(n) AS labels,
               COUNT {{ (n)--(m) WHERE NOT m:{bridge_labels} AND ({sec_m}) }} AS degree,
               coalesce(n.displayDate,
                        n.startDate + (CASE WHEN n.endDate IS NOT NULL THEN "-" + n.endDate ELSE "" END),
                        n.date, toString(n.year), n.published_at, n.aired_date) AS display_date,
               CASE WHEN ($node_id <> "" AND {self._id_pred('n', node_id, 'node_id')})
                      OR ($node_name <> "" AND toLower(n.name) = toLower($node_name))
                    THEN 0 ELSE 1 END AS match_rank
        ORDER BY match_rank ASC, size(n.name) ASC
        LIMIT 1
        """
        result = self._exec_query(
            query,
            **self._security_params(),
            node_id=node_id or "",
            node_name=node_name or "",
        )
        if not result.records:
            return None
        r = result.records[0]
        return {
            "element_id": r["element_id"],
            "node_id": r["node_id"],
            "name": r["name"],
            "labels": r["labels"] or [],
            "degree": r["degree"] or 0,
            "display_date": r["display_date"],
        }

    def _collect_context_facts(self, element_id: str, keywords: set) -> list:
        """1-hop structural facts for infer_context_on_demand, grouped by (relationship type,
        direction), ranked by query-keyword match then ascending neighbor degree (same
        hub-avoidance principle as connect_knowledge_on_demand's log-degree edge weight — a
        specific, low-degree neighbor explains more than a generic hub), and hard-capped both
        per group and across groups so a high-degree node cannot produce an unbounded payload.

        NOT n:{bridge_labels} on the neighbor is security-relevant, not cosmetic: without it,
        PreparatoryNote/Chunk content could surface to a viewer not authorized for it.
        """
        from domain_registry import get_bridge_label_string, get_context_caps
        bridge_labels = get_bridge_label_string()
        sec_m = self._get_security_clause("m")
        per_cap, group_cap = get_context_caps()

        query = f"""
        MATCH (n) WHERE elementId(n) = $element_id
        MATCH (n)-[r]-(m)
        WHERE elementId(m) <> $element_id
          AND NOT m:{bridge_labels}
          AND m.name IS NOT NULL
          AND ({sec_m})

        WITH type(r) AS rel_type,
             CASE WHEN startNode(r) = n THEN 'outgoing' ELSE 'incoming' END AS direction,
             m.name AS neighbor_name,
             labels(m) AS neighbor_labels,
             COUNT {{ (m)--() }} AS neighbor_degree,
             coalesce(m.displayDate,
                      m.startDate + (CASE WHEN m.endDate IS NOT NULL THEN "-" + m.endDate ELSE "" END),
                      m.date, toString(m.year), m.published_at, m.aired_date) AS neighbor_date,
             CASE WHEN size($keywords) > 0
                   AND any(k IN $keywords WHERE toLower(coalesce(m.name, '')) CONTAINS k)
                  THEN 0 ELSE 1 END AS kw_rank

        ORDER BY kw_rank ASC, neighbor_degree ASC, neighbor_name ASC, rel_type ASC

        WITH rel_type, direction,
             collect({{ name: neighbor_name,
                        type: neighbor_labels[0],
                        labels: neighbor_labels,
                        degree: neighbor_degree,
                        date: neighbor_date,
                        keyword_match: kw_rank = 0 }})[0..{per_cap}] AS neighbors,
             count(*) AS total_count,
             min(kw_rank) AS best_kw_rank,
             min(neighbor_degree) AS best_degree

        RETURN rel_type AS relationship, direction, total_count, neighbors
        ORDER BY best_kw_rank ASC, best_degree ASC, relationship ASC, direction ASC
        LIMIT {group_cap}
        """
        result = self._exec_query(
            query,
            **self._security_params(),
            element_id=element_id,
            keywords=sorted(keywords) if keywords else [],
        )
        return [
            {
                "relationship": rec["relationship"],
                "direction": rec["direction"],
                "total_count": rec["total_count"],
                "neighbors": rec["neighbors"],
            }
            for rec in result.records
        ]

    def _render_fact_sentences(self, node_row: dict, facts: list, keywords: set) -> str:
        """Deterministic recitation of 1-hop structural facts — the hub/degree framing sentence,
        one sentence per (relationship, direction) group, and a keyword-priority sentence if
        applicable. Shared by _render_context_summary (inferred-only) and
        _render_combined_narrative (merged with authored content) so the two render paths can't
        drift. Returns "" when there are no facts — callers own the empty-state wording, since
        it differs (inferred-only vs. combined-with-authored vs. standalone tool)."""
        from domain_registry import CONTEXT_HUB_DEGREE_THRESHOLD

        if not facts:
            return ""

        name = node_row.get("name") or "This node"
        ntype = (node_row.get("labels") or ["Node"])[0]
        degree = node_row.get("degree", 0)
        is_hub = degree >= CONTEXT_HUB_DEGREE_THRESHOLD

        parts = []
        if is_hub:
            parts.append(
                f"{ntype} '{name}' is a high-connectivity landmark with {degree} connection(s) "
                f"visible in your authorized view; the most specific among them:"
            )
        else:
            parts.append(
                f"{ntype} '{name}' has {degree} connection(s) visible in your authorized view."
            )

        for group in facts:
            neighbor_strs = []
            for n in group["neighbors"]:
                date_part = f", {n['date']}" if n.get("date") else ""
                neighbor_strs.append(f"'{n['name']}' ({n['type']}{date_part})")
            joined = ", ".join(neighbor_strs)
            direction_word = "Incoming" if group["direction"] == "incoming" else "Outgoing"
            connector = "from" if group["direction"] == "incoming" else "to"
            total = group["total_count"]
            suffix = f" — {total} total" if total > len(group["neighbors"]) else ""
            parts.append(f"{direction_word} {group['relationship']} {connector} {joined}{suffix}.")

        if keywords:
            parts.append(f"Prioritized by match with: {', '.join(sorted(keywords))}.")

        return " ".join(parts)

    def _render_context_summary(self, node_row: dict, facts: list, keywords: set) -> str:
        """Deterministic f-string recitation of structural facts — no LLM call, exactly like
        connect_knowledge_on_demand's bridge_summary. Phrasing into fuller natural-language
        prose (if wanted) happens downstream, by whatever LLM consumes this — never here."""
        name = node_row.get("name") or "This node"
        ntype = (node_row.get("labels") or ["Node"])[0]

        if not facts:
            return (
                f"No connections visible in your authorized view for '{name}' ({ntype}), "
                f"and no narrative context is recorded for it."
            )

        sentences = self._render_fact_sentences(node_row, facts, keywords)
        return "Inferred from graph structure — no authored narrative exists for this node. " + sentences

    def _render_combined_narrative(self, authored_narratives: list, node_row: dict, facts: list, keywords: set) -> str:
        """Merges authored PreparatoryNote content with inferred structural facts into ONE
        narrative string, with inline provenance labels ("Authored:" / "Inferred from graph:")
        so a downstream consumer (e.g. the career-domain biographer LLM prompt) can still tell
        directly-stated fact from graph-derived inference apart, even though they're now
        combined. Reverses the 2026-08-03 "never merge" decision — see
        documents/architecture/node-context-inference-2026-08-03.md §5 addendum (2026-08-06).

        Deterministic string composition only — no LLM call. This is a permanent architectural
        guarantee shared with _render_context_summary/_render_fact_sentences, enforced by
        tdd/verify_infer_context.py::test_07_no_llm_call_in_layer via source inspection.

        - No authored content, facts present: inferred-only, no empty "Authored:" header —
          this is what makes the inferred narrative stand in for the narrative itself when no
          note exists, rather than being suppressed or shown as a secondary block.
        - Authored content present, facts present: both sections, in that order.
        - Authored content present, no facts: authored section only.
        - Neither: falls through to the same viewer-relative sparse wording
          _render_context_summary uses for its own no-facts case (never an absolute "has no
          connections" claim — a genuinely orphaned node and a node whose neighbors are all
          permission-masked must stay indistinguishable at this layer, by design).
        """
        fact_sentences = self._render_fact_sentences(node_row, facts, keywords)
        return self._compose_narrative(authored_narratives, fact_sentences, node_row)

    @staticmethod
    def _compose_narrative(authored_narratives: list, inferred: str, node_row: dict) -> str:
        """The "Authored:" / "Inferred from graph:" composition shared by combined_narrative and
        panel_narrative, so the provenance labels and the empty-state wording can't drift."""
        authored = [n for n in (authored_narratives or []) if n]
        if authored and inferred:
            return "Authored: " + "\n\n".join(authored) + "\n\nInferred from graph: " + inferred
        if authored:
            return "Authored: " + "\n\n".join(authored)
        if inferred:
            return "Inferred from graph: " + inferred

        name = node_row.get("name") or "This node"
        ntype = (node_row.get("labels") or ["Node"])[0]
        return (
            f"No connections visible in your authorized view for '{name}' ({ntype}), "
            f"and no narrative context is recorded for it."
        )

    # ── Bento panel "in this view" summary (design 2026-11-03 §3.2 A, §3.3) ──────────────────────
    # Aggregates written as sentences instead of one sentence per edge (the edges are already on
    # screen). Every number and name comes from Neo4j rows; no LLM call (test_07 still holds).

    def _collect_outline(self, element_id: str) -> dict:
        """A document's top-level sections for the panel's Outline, in document order, security-filtered.
        Returns {"sections": [{title, level, page_start}], "total": n} (total = all visible top levels)."""
        from domain_registry import PANEL_OUTLINE_MAX, PANEL_OUTLINE_MIN_LEVEL, PANEL_OUTLINE_MAX_LEVEL
        from schema_guard import DOCUMENT_OUTLINE_RELATIONSHIP
        sec_s = self._get_security_clause("s")
        query = f"""
        MATCH (n) WHERE elementId(n) = $element_id
        MATCH (n)-[:{DOCUMENT_OUTLINE_RELATIONSHIP}]->(s)
        WHERE coalesce(s.level, 1) >= $min_level AND coalesce(s.level, 1) <= $max_level AND coalesce(s.title, s.name) IS NOT NULL AND ({sec_s})
        WITH s ORDER BY coalesce(s.order, 0), coalesce(s.page_start, 0)
        WITH collect({{title: coalesce(s.title, s.name), level: coalesce(s.level, 1), page_start: s.page_start}}) AS tops
        RETURN tops[..$cap] AS sections, size(tops) AS total
        """
        rec = self._exec_query(query, **self._security_params(), element_id=element_id,
                               min_level=PANEL_OUTLINE_MIN_LEVEL, max_level=PANEL_OUTLINE_MAX_LEVEL,
                               cap=PANEL_OUTLINE_MAX).records
        if not rec:
            return {"sections": [], "total": 0}
        return {"sections": rec[0]["sections"] or [], "total": rec[0]["total"] or 0}

    @staticmethod
    def _clean_visible_ids(visible_node_ids) -> list:
        """The browser's on-screen node_ids: strings only, de-duplicated, capped. Not trusted:
        _collect_view_summary_rows keeps only ids that pass the security clause."""
        from domain_registry import CONTEXT_VISIBLE_IDS_MAX
        if not isinstance(visible_node_ids, list):
            return []
        out, seen = [], set()
        for i in visible_node_ids:
            if isinstance(i, str) and i and i not in seen:
                seen.add(i)
                out.append(i)
                if len(out) >= CONTEXT_VISIBLE_IDS_MAX:
                    break
        return out

    def _collect_view_summary_rows(self, element_id: str, visible_ids: list) -> tuple:
        """Rows for _render_view_summary.
        - type_rows: the node's neighbours grouped by label set, with counts and dated names.
        - pair_rows: (on-screen node, neighbour it shares with this node). On-screen ids that fail
          the security clause match nothing, so they are dropped silently (an error would confirm
          that a hidden node exists, §3.3)."""
        from domain_registry import (get_bridge_label_string, CONTEXT_SUMMARY_DATE_SCAN_MAX,
                                     CONTEXT_SUMMARY_PAIR_SCAN_MAX)
        bridge_labels = get_bridge_label_string()
        sec_m = self._get_security_clause("m")
        date_m = _date_expression("m")
        type_query = f"""
        MATCH (n) WHERE elementId(n) = $element_id
        MATCH (n)--(m)
        WHERE elementId(m) <> $element_id AND NOT m:{bridge_labels} AND m.name IS NOT NULL AND ({sec_m})
        WITH DISTINCT m
        WITH m, {date_m} AS d
        WITH labels(m) AS labels, count(*) AS cnt,
             collect(CASE WHEN d IS NOT NULL THEN {{name: m.name, date: toString(d)}} END) AS dated
        RETURN labels, cnt, dated[..$date_cap] AS dated
        """
        type_result = self._exec_query(type_query, **self._security_params(),
                                       element_id=element_id, date_cap=CONTEXT_SUMMARY_DATE_SCAN_MAX)
        type_rows = [{"labels": r["labels"] or [], "count": r["cnt"], "dated": r["dated"] or []}
                     for r in type_result.records]

        pair_rows = []
        if visible_ids:
            sec_v = self._get_security_clause("v")
            sec_s = self._get_security_clause("s")
            pair_query = f"""
            MATCH (n) WHERE elementId(n) = $element_id
            MATCH (v)
            WHERE v.node_id IN $visible_ids AND elementId(v) <> $element_id
              AND NOT v:{bridge_labels} AND v.name IS NOT NULL AND ({sec_v})
            MATCH (n)--(s)--(v)
            WHERE s <> n AND s <> v AND NOT s:{bridge_labels} AND s.name IS NOT NULL AND ({sec_s})
            RETURN DISTINCT v.node_id AS v_id, v.name AS v_name, labels(v) AS v_labels, s.name AS s_name,
                   labels(s) AS s_labels, COUNT {{ (s)--() }} AS s_degree, COUNT {{ (v)--() }} AS v_degree
            LIMIT $pair_cap
            """
            pair_result = self._exec_query(pair_query, **self._security_params(), element_id=element_id,
                                           visible_ids=visible_ids, pair_cap=CONTEXT_SUMMARY_PAIR_SCAN_MAX)
            pair_rows = [r.data() for r in pair_result.records]
        return type_rows, pair_rows

    @staticmethod
    def _render_view_summary(node_row: dict, type_rows: list, pair_rows: list) -> str:
        """Deterministic sentences from _collect_view_summary_rows (no LLM call). Each sentence is
        written only when its data exists:
        1. what the node connects to, by type, and which content domains that spans;
        2. the time span of its dated neighbours and the most recent one;
        3. the on-screen nodes it shares the most neighbours with;
        4. where it sits: "One of N <type>s in this view connected to 'X'".
        Weak shared neighbours are not counted at all (design §3.3b): hubs (degree >=
        CONTEXT_HUB_DEGREE_THRESHOLD, e.g. the founder's Person node, linked to every career item)
        and CONTEXT_SUMMARY_WEAK_LABELS (Category section headers). "Shared with a hub" says nothing
        (same reason as design §5.5). The rest are listed most specific first (lowest degree)."""
        from domain_registry import (CONTEXT_SUMMARY_MAX_TYPES, CONTEXT_SUMMARY_MAX_SHARED_NAMES,
                                     CONTEXT_SUMMARY_MAX_PEERS, CONTEXT_SUMMARY_MIN_GROUP,
                                     CONTEXT_SUMMARY_MIN_SHARED, CONTEXT_HUB_DEGREE_THRESHOLD,
                                     CONTEXT_SUMMARY_WEAK_LABELS,
                                     CONTENT_DOMAINS, get_source_domains, get_domain_display_name)
        name = node_row.get("name") or "This node"
        ntype = _display_type(node_row.get("labels"))
        sentences = []

        counts, domains, dated = {}, set(), []
        for row in type_rows or []:
            t = _display_type(row.get("labels"))
            counts[t] = counts.get(t, 0) + (row.get("count") or 0)
            domains.update(get_source_domains(row.get("labels")))
            dated.extend(row.get("dated") or [])
        total = sum(counts.values())
        if total:
            ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
            parts = [f"{c} {_plural(c, t)}" for t, c in ordered[:CONTEXT_SUMMARY_MAX_TYPES]]
            rest = sum(c for _, c in ordered[CONTEXT_SUMMARY_MAX_TYPES:])
            if rest:
                parts.append(f"{rest} {_plural(rest, 'other item')}")
            s = f"{ntype} '{name}' connects to {total} {_plural(total, 'item')} you can see: {_join_words(parts)}"
            if len(domains) > 1:
                names = [get_domain_display_name(d) for d in CONTENT_DOMAINS if d in domains]
                s += f", across {_join_words(names)} content"
            sentences.append(s + ".")

        years = []
        for d in dated:
            m = _YEAR_RE.search(str(d.get("date") or ""))
            if m and d.get("name"):
                years.append((int(m.group(0)), d["name"]))
        if years:
            lo = min(y for y, _ in years)
            hi = max(y for y, _ in years)
            latest = sorted(n for y, n in years if y == hi)[0]
            k = len(years)
            if lo == hi:
                sentences.append(f"Its {k} dated {_plural(k, 'connection')} "
                                 f"{'is' if k == 1 else 'are all'} from {lo}.")
            else:
                sentences.append(f"Its {k} dated connections run from {lo} to {hi}; "
                                 f"the most recent is '{latest}' ({hi}).")

        weak_labels = set(CONTEXT_SUMMARY_WEAK_LABELS)
        peers, s_degree = {}, {}
        for p in pair_rows or []:
            # Weak shared neighbours (hubs, section headers) are not counted, and a weak on-screen node
            # gets no sentence: "shares X with a section header / the founder hub" says nothing (§3.3b).
            if (p.get("s_degree") or 0) >= CONTEXT_HUB_DEGREE_THRESHOLD or set(p.get("s_labels") or []) & weak_labels:
                continue
            if (p.get("v_degree") or 0) >= CONTEXT_HUB_DEGREE_THRESHOLD or set(p.get("v_labels") or []) & weak_labels:
                continue
            entry = peers.setdefault(p["v_id"], {"name": p["v_name"], "labels": p.get("v_labels"), "shared": set()})
            entry["shared"].add(p["s_name"])
            s_degree[p["s_name"]] = max(s_degree.get(p["s_name"], 0), p.get("s_degree") or 0)
        ranked = sorted((e for e in peers.values() if len(e["shared"]) >= CONTEXT_SUMMARY_MIN_SHARED),
                        key=lambda e: (-len(e["shared"]), e["name"]))
        for e in ranked[:CONTEXT_SUMMARY_MAX_PEERS]:
            shared = sorted(e["shared"], key=lambda n: (s_degree.get(n, 0), n))
            k = len(shared)
            quoted = ", ".join(shared[:CONTEXT_SUMMARY_MAX_SHARED_NAMES])
            if k > CONTEXT_SUMMARY_MAX_SHARED_NAMES:
                quoted += f" and {k - CONTEXT_SUMMARY_MAX_SHARED_NAMES} more"
            sentences.append(f"Shares {k} {_plural(k, 'connection')} ({quoted}) with "
                             f"{_display_type(e['labels'])} '{e['name']}' in this view.")

        same_type_by_shared = {}
        for vid, e in peers.items():
            if _display_type(e["labels"]) == ntype:
                for s_name in e["shared"]:
                    same_type_by_shared.setdefault(s_name, set()).add(vid)
        if same_type_by_shared:
            s_name, vids = sorted(same_type_by_shared.items(), key=lambda kv: (-len(kv[1]), kv[0]))[0]
            group = len(vids) + 1
            if group >= CONTEXT_SUMMARY_MIN_GROUP:
                sentences.append(f"One of {group} {_plural(group, ntype)} in this view connected to '{s_name}'.")

        return " ".join(sentences)

    def infer_context_on_demand(
        self,
        node_id: Optional[str] = None,
        node_name: Optional[str] = None,
        query_context: Optional[str] = None,
    ) -> str:
        """
        Explain WHY a node matters by reciting its structural position in the graph — the
        relationships it participates in, the named entities on the other end, their types
        and dates, and how central or peripheral it is. Use this when a node has no authored
        narrative or description of its own (a bare Technology, Concept, or Topic), or when
        the user asks "why does this matter", "why did this show up", or "what is this
        connected to".

        Returns FACTS ONLY — a deterministic Cypher-computed recitation, exactly like
        connect_knowledge_on_demand's bridge_summary. No LLM call happens in this method.
        Callers may phrase these facts in natural language but must not state intent,
        motivation, causation, or significance that is not literally present in the facts.

        query_context (optional): the user's original question, verbatim. Reuses
        _extract_bridge_keywords() — a hop into a neighbor whose name literally matches a
        keyword from this text is prioritized in the returned facts, same query-aware
        ranking rationale as connect_knowledge_on_demand.

        Zero-write guarantee: nothing is persisted to Neo4j. Deliberately returns no
        `nodes`/`links`/`virtual_links` keys — this never extends the rendered graph, only
        explains what is already there.
        """
        if not node_id and not node_name:
            return json.dumps({"error": "node_id or node_name is required"})

        try:
            node_row = self._resolve_context_node(node_id, node_name)
            if not node_row:
                return json.dumps({
                    "node": None,
                    "context_facts": [],
                    "context_tier": "none",
                    "provenance": "inferred_structural",
                    "context_summary": f"No node found matching '{node_name or node_id}'.",
                })

            keywords = self._extract_bridge_keywords(query_context)
            facts = self._collect_context_facts(node_row["element_id"], keywords)

            from domain_registry import CONTEXT_HUB_DEGREE_THRESHOLD
            degree = node_row.get("degree", 0)
            hub_tier = "landmark" if degree >= CONTEXT_HUB_DEGREE_THRESHOLD else "specific"
            context_tier = "inferred" if facts else "sparse"
            summary = self._render_context_summary(node_row, facts, keywords)

            return json.dumps({
                "node": {
                    "name": node_row["name"],
                    "type": (node_row["labels"] or ["Node"])[0],
                    "labels": node_row["labels"],
                    "node_id": node_row["node_id"],
                    "element_id": node_row["element_id"],
                    "degree": degree,
                    "display_date": node_row.get("display_date"),
                },
                "context_facts": facts,
                "matched_keywords": sorted(keywords) if keywords else [],
                "hub_tier": hub_tier,
                "context_tier": context_tier,
                "provenance": "inferred_structural",
                "context_summary": summary,
            }, indent=2)
        except Exception as e:
            import traceback
            traceback.print_exc()
            return tool_error_json(e)

    def get_composition_subtree(self, root_node_id: str, max_depth: int = 5) -> dict:
        """BFS over COMPOSITION_RELATIONSHIPS to compute the subtree of a root node.

        Returns child_node_ids (shareable) and private_node_ids (is_private=true, excluded from shares).
        Used by the gateway /api/share/infer and /api/share/user endpoints.
        """
        from schema_guard import COMPOSITION_RELATIONSHIPS
        rels = "|".join(COMPOSITION_RELATIONSHIPS)
        query = f"""
            MATCH (root {{node_id: $root_id, tenant_id: $tenant_id}})
            MATCH (root)-[:{rels}*1..{max_depth}]->(child)
            WHERE child.node_id IS NOT NULL
              AND NOT child.tenant_id IN ['SYSTEM', 'PUBLIC']
            RETURN DISTINCT child.node_id AS node_id, child.is_private AS is_private
        """
        result = self._exec_query(query, root_id=root_node_id, tenant_id=self.tenant_id)
        child_node_ids   = [r["node_id"] for r in result.records if not r.get("is_private")]
        private_node_ids = [r["node_id"] for r in result.records if r.get("is_private")]
        return {"child_node_ids": child_node_ids, "private_node_ids": private_node_ids}

    def nodes_in_tenant(self, node_ids: list, owner_id: str = "") -> dict:
        """Classify node_ids for the gateway's owner share checks (S2-43, S2-44):
        `own` = in this tenant (the owner may manage them, incl. nodes with no Permify owner tuple, S2-41),
        except nodes another user added (`owner_id` set and not `owner_id`, 2026-10-28): those go through
        Permify `can_share` like for anyone else;
        `everyone` = SYSTEM/PUBLIC (already visible to everyone, so not shareable).
        Internal call only (Bento, no end-user identity)."""
        from schema_guard import NODES_IN_TENANT_MAX_IDS, VISIBLE_TO_EVERYONE_TENANTS
        ids = _bounded_ids(node_ids, NODES_IN_TENANT_MAX_IDS)   # D-42 B3: refuse above the limit, never truncate
        if not ids:
            return {"own": [], "everyone": []}
        result = self._exec_query(
            "MATCH (n) WHERE n.node_id IN $node_ids AND (n.tenant_id = $tenant_id OR n.tenant_id IN $everyone_tenants) "
            "RETURN DISTINCT n.node_id AS node_id, n.tenant_id = $tenant_id AS in_tenant, "
            "n.owner_id IS NULL OR n.owner_id = $owner_id AS by_owner",
            node_ids=ids, tenant_id=self.tenant_id, everyone_tenants=VISIBLE_TO_EVERYONE_TENANTS, owner_id=owner_id,
        )
        return {"own": [r["node_id"] for r in result.records if r["in_tenant"] and r["by_owner"]],
                "everyone": [r["node_id"] for r in result.records if not r["in_tenant"]]}

    @staticmethod
    def _composition_reach(src: str, dst: str, min_depth: int, path_var: str = "") -> str:
        """The ONE composition expansion (Revision 3.1 of the shared-with-me design): `(src)-[:C1|C2*min..MAX]->(dst)`
        over COMPOSITION_RELATIONSHIPS to SHARE_INHERITANCE_MAX_DEPTH, i.e. exactly what Permify parent tuples let a
        shared root grant. share_roots and shared_view both build their MATCH from it ("one list, two readers")."""
        from schema_guard import COMPOSITION_RELATIONSHIPS, SHARE_INHERITANCE_MAX_DEPTH
        prefix = f"{path_var} = " if path_var else ""
        return f"{prefix}({src})-[:{'|'.join(COMPOSITION_RELATIONSHIPS)}*{min_depth}..{SHARE_INHERITANCE_MAX_DEPTH}]->({dst})"

    def share_roots(self, node_ids: list, owner_id: str = "") -> dict:
        """Root selection for a share (unified shares §3, 2026-10-29). Internal call only (Bento).
        Of the node ids the sharer selected (e.g. every node of a graph view):
        - `unknown`: not a node in this tenant or SYSTEM/PUBLIC (grouper/display-only ids) → dropped;
        - `everyone`: SYSTEM/PUBLIC, already visible to all → dropped (never refused);
        - `others`: in the tenant but added by another user → the gateway checks Permify `can_share`;
        - `roots`: the sharer's nodes (plus `others` once allowed) with no ancestor in the selection
          (a descendant is covered by inheritance, so a tuple on it would be redundant);
        - `covered`: selected nodes under another selected node;
        - `total_nodes`: roots plus everything under them (what the recipient can reach).
        """
        from schema_guard import NODES_IN_TENANT_MAX_IDS, VISIBLE_TO_EVERYONE_TENANTS
        ids = _bounded_ids(node_ids, NODES_IN_TENANT_MAX_IDS)   # D-42 B3: refuse above the limit, never truncate
        empty = {"roots": [], "covered": [], "others": [], "everyone": [], "unknown": [], "total_nodes": 0}
        if not ids:
            return empty
        found = self._exec_query(
            "MATCH (n) WHERE n.node_id IN $node_ids AND (n.tenant_id = $tenant_id OR n.tenant_id IN $everyone_tenants) "
            "RETURN DISTINCT n.node_id AS node_id, n.tenant_id = $tenant_id AS in_tenant, "
            "n.owner_id IS NULL OR n.owner_id = $owner_id AS by_owner",
            node_ids=ids, tenant_id=self.tenant_id, everyone_tenants=VISIBLE_TO_EVERYONE_TENANTS, owner_id=owner_id,
        ).records
        kind = {r["node_id"]: ("own" if r["by_owner"] else "others") if r["in_tenant"] else "everyone" for r in found}
        candidates = [i for i in ids if kind.get(i) in ("own", "others")]
        covered = set()
        if len(candidates) > 1:
            covered = {r["node_id"] for r in self._exec_query(
                f"MATCH {self._composition_reach('a', 'c', 1)} "
                "WHERE a.node_id IN $candidates AND c.node_id IN $candidates AND a.tenant_id = $tenant_id "
                "RETURN DISTINCT c.node_id AS node_id",
                candidates=candidates, tenant_id=self.tenant_id).records}
        roots = [i for i in candidates if i not in covered]
        total = 0
        if roots:
            # Same level expansion and pruning rule as shared_view (one helper), counted only: what the recipient can reach.
            from domain_registry import PRIVATE_LABELS
            total = self._exec_query(self._shared_view_query(count_only=True, hide_private=True), roots=roots,
                                     private_labels=list(PRIVATE_LABELS), **self._security_params()).records[0]["total"]
        return {"roots": roots, "covered": [i for i in candidates if i in covered],
                "others": [i for i in candidates if kind[i] == "others"],
                "everyone": [i for i in ids if kind.get(i) == "everyone"],
                "unknown": [i for i in ids if i not in kind], "total_nodes": total}

    @staticmethod
    def _shared_view_node(node) -> dict:
        """One node as a shared view shows it (same fields as nodes_by_ids). `tier` is SYSTEM/PUBLIC or "org" (never the
        organization's id): the gateway's saved copy keeps only public tiers (S3-7 §1.3 step 3)."""
        from domain_registry import display_type
        from schema_guard import DISPLAY_NAME_FIELDS, VISIBLE_TO_EVERYONE_TENANTS
        props = dict(node)
        labels = list(node.labels)
        name = next((str(props[f]) for f in DISPLAY_NAME_FIELDS if props.get(f)), "")
        return {"id": node.element_id, "element_id": node.element_id, "node_id": props.get("node_id"),
                "name": name[:200], "type": display_type(labels),
                "labels": labels, "description": (props.get("description") or "")[:500],
                "url": props.get("uri") or props.get("url"), "display_date": props.get("displayDate"),
                "tier": props.get("tenant_id") if props.get("tenant_id") in VISIBLE_TO_EVERYONE_TENANTS else "org"}

    def _with_neighbour_counts(self, nodes: list) -> list:
        """Adds `neighbours`: how many distinct nodes next to each one the caller may see (same relations and rule as
        graph_neighbourhood). The share-link page shows ⊕ only when this exceeds what is on screen (2026-12-01)."""
        import json as _json
        from schema_guard import TRAVERSAL_RELATIONSHIPS, COMPOSITION_RELATIONSHIPS
        ids = [n["node_id"] for n in nodes if n.get("node_id")]
        if not ids:
            return nodes
        rels = list(dict.fromkeys(TRAVERSAL_RELATIONSHIPS + COMPOSITION_RELATIONSHIPS))
        counts = {r["id"]: r["c"] for r in self._exec_query(f"""
            MATCH (n) WHERE n.node_id IN $ids
            OPTIONAL MATCH (n)-[r]-(m)
            WHERE type(r) IN {_json.dumps(rels)} AND m.node_id IS NOT NULL AND {self._get_security_clause('m')}
            RETURN n.node_id AS id, count(DISTINCT m) AS c""", ids=ids, **self._security_params()).records}
        for n in nodes:
            n["neighbours"] = int(counts.get(n.get("node_id"), 0))
        return nodes

    def _links_between(self, node_ids: list) -> list:
        if len(node_ids) < 2:
            return []
        return [{"source": r["s"], "target": r["t"], "type": r["type"]} for r in self._exec_query(
            "MATCH (a)-[r]->(b) WHERE a.node_id IN $visible AND b.node_id IN $visible "
            "RETURN DISTINCT elementId(a) AS s, elementId(b) AS t, type(r) AS type",
            visible=node_ids).records]

    def profile_graph(self, person_node_id: str, max_nodes: int = 300) -> dict:
        """A profile link's view (guest-access design 2026-12-01 §4, S2-100 A): the Person and its career graph,
        resolved live, so new items appear without re-sharing. Walks traversal relationships up to
        PROFILE_GRAPH_DEPTH through PROFILE_GRAPH_LABELS only; every node on the path passes the caller's security
        clause (for a link: its Permify scope + SYSTEM/PUBLIC, never notes). Nearest first, at most max_nodes."""
        import json as _json
        from schema_guard import TRAVERSAL_RELATIONSHIPS, LINK_PROFILE_MAX_NODES
        from domain_registry import PROFILE_GRAPH_LABELS, PROFILE_GRAPH_DEPTH
        limit = max(1, min(int(max_nodes or LINK_PROFILE_MAX_NODES), LINK_PROFILE_MAX_NODES))
        records = self._exec_query(f"""
            MATCH (p {{node_id: $root}}) WHERE {self._get_security_clause('p')}
            OPTIONAL MATCH path = (p)-[*1..{int(PROFILE_GRAPH_DEPTH)}]-(m)
            WHERE ALL(r IN relationships(path) WHERE type(r) IN {_json.dumps(TRAVERSAL_RELATIONSHIPS)})
              AND ALL(x IN nodes(path)[1..] WHERE any(l IN labels(x) WHERE l IN $labels) AND {self._get_security_clause('x')})
            WITH p, m, min(length(path)) AS d
            ORDER BY d ASC
            WITH p, collect(m)[0..$limit] AS ms
            RETURN p, ms""", root=str(person_node_id), labels=PROFILE_GRAPH_LABELS, limit=limit - 1,
            **self._security_params()).records
        if not records:
            return {"nodes": [], "links": []}
        nodes = [self._shared_view_node(records[0]["p"])] + [self._shared_view_node(m) for m in records[0]["ms"] if m is not None]
        nodes = self._with_neighbour_counts(list({n["node_id"]: n for n in nodes}.values()))
        return {"nodes": nodes, "links": self._links_between([n["node_id"] for n in nodes])}

    def graph_neighbourhood(self, node_id: str, max_nodes: int = 30) -> dict:
        """Double-click expand on a share link (S2-100 C): the node and its direct neighbours over traversal
        relationships that the caller may see (for a link: its scope + SYSTEM/PUBLIC, never notes), at most
        max_nodes, as {nodes, links} like nodes_by_ids. Read-only."""
        import json as _json
        from schema_guard import TRAVERSAL_RELATIONSHIPS, COMPOSITION_RELATIONSHIPS, LINK_EXPAND_MAX_NODES
        limit = max(1, min(int(max_nodes or LINK_EXPAND_MAX_NODES), LINK_EXPAND_MAX_NODES))
        # A document's parts (sections, blocks) hang off composition relations, which the link inherits through
        # (2026-12-01: expand on a paper showed no sections). Parts first, in document order.
        rels = list(dict.fromkeys(TRAVERSAL_RELATIONSHIPS + COMPOSITION_RELATIONSHIPS))
        records = self._exec_query(f"""
            MATCH (c) WHERE {self._id_pred('c', node_id)} AND {self._get_security_clause('c')}
            OPTIONAL MATCH (c)-[r]-(m)
            WHERE type(r) IN {_json.dumps(rels)} AND m.node_id IS NOT NULL
              AND {self._get_security_clause('m')}
            WITH c, m, CASE WHEN type(r) IN $composition THEN 0 ELSE 1 END AS part
            ORDER BY part ASC, coalesce(m.order, 1000000) ASC, coalesce(m.name, m.title, m.text, '') ASC
            WITH c, collect(DISTINCT m)[0..$limit] AS ms
            RETURN c, ms""", id=str(node_id), limit=limit, composition=COMPOSITION_RELATIONSHIPS,
            **self._security_params()).records
        if not records:
            return {"nodes": [], "links": []}
        nodes = [self._shared_view_node(records[0]["c"])] + [self._shared_view_node(m) for m in records[0]["ms"] if m is not None]
        nodes = self._with_neighbour_counts(nodes)
        return {"nodes": nodes, "links": self._links_between([n["node_id"] for n in nodes])}

    @staticmethod
    def _id_pred(var: str, value, param: str = "id") -> str:
        """The ONE predicate that selects a node by the id a client holds: the Neo4j elementId ("4:<uuid>:<n>") or the
        `node_id` UUID property. Share-link views carry both on every node and callers disagree on which they send (see
        _resolve_context_node). The forms are exclusive (a UUID never contains ':'), so ONE form is chosen and the
        planner keeps its index seek / NodeByElementIdSeek (an OR on an unlabeled MATCH would scan). The caller must
        pass $<param> (AP-2). Used by get_node_details, node_adjacent, graph_neighbourhood, group_members and
        _resolve_context_node."""
        return f"elementId({var}) = ${param}" if ":" in str(value or "") else f"{var}.node_id = ${param}"

    def node_adjacent(self, node_id: str, candidate_ids: list) -> dict:
        """Guest L1 (retro review 2026-12-15): is `node_id` visible to the caller, and does it have a direct edge (over
        the same relations as graph_neighbourhood) to any visible node in `candidate_ids`? An exact check, not a capped
        neighbourhood read, so a node with many neighbours is not wrongly refused. Read-only.
        `node_id` or `candidate_ids` may be a UUID node_id or a Neo4j elementId (either form matches).
        Returns {"visible", "in_view" (the node itself is one of the candidates), "adjacent", "node_id" (its UUID, or its
        elementId when it has none)}."""
        import json as _json
        from schema_guard import TRAVERSAL_RELATIONSHIPS, COMPOSITION_RELATIONSHIPS, LINK_ADJACENCY_MAX_IDS
        ids = list(dict.fromkeys(str(i) for i in (candidate_ids or []) if i))
        if len(ids) > LINK_ADJACENCY_MAX_IDS:   # the gateway batches by this limit; never drop ids silently
            print(f"[node_adjacent] {len(ids)} candidate ids exceed {LINK_ADJACENCY_MAX_IDS}; only the first {LINK_ADJACENCY_MAX_IDS} are compared (gateway should batch)")
            ids = ids[:LINK_ADJACENCY_MAX_IDS]
        rels = list(dict.fromkeys(TRAVERSAL_RELATIONSHIPS + COMPOSITION_RELATIONSHIPS))
        records = self._exec_query(f"""
            MATCH (c) WHERE {self._id_pred('c', node_id)} AND {self._get_security_clause('c')}
            OPTIONAL MATCH (c)-[r]-(m)
            WHERE type(r) IN {_json.dumps(rels)} AND (m.node_id IN $candidates OR elementId(m) IN $candidates)
              AND {self._get_security_clause('m')}
            WITH c, count(m) AS edges, (c.node_id IN $candidates OR elementId(c) IN $candidates) AS in_view
            RETURN c.node_id AS node_id, elementId(c) AS element_id, in_view, edges > 0 AS adjacent
            ORDER BY in_view DESC, edges DESC
            LIMIT 2""", id=str(node_id), candidates=ids, **self._security_params()).records
        if not records:
            return {"visible": False, "in_view": False, "adjacent": False, "node_id": None}
        if len(records) > 1:   # one id must select one node; flag the ambiguity, answer for the best match only
            print(f"[node_adjacent] id {str(node_id)[:60]!r} matched more than one node; answering for the best match")
        r = records[0]
        # node_id (UUID) when the node has one, else its elementId: Bento resolves both forms everywhere.
        return {"visible": True, "in_view": bool(r["in_view"]), "adjacent": bool(r["adjacent"]), "node_id": r["node_id"] or r["element_id"]}

    def group_members(self, node_id: str, max_members: int = 50) -> list:
        """A grouper's items for its panel (S2-100 B): for a Category or Company, the nodes directly under it that
        the caller may see (name, type, dates, node_id), newest first. Empty for other node types."""
        import json as _json
        from schema_guard import TRAVERSAL_RELATIONSHIPS, LINK_MEMBERS_MAX, VISIBLE_TO_EVERYONE_TENANTS
        from domain_registry import MEMBER_LIST_LABELS, display_type
        limit = max(1, min(int(max_members or LINK_MEMBERS_MAX), LINK_MEMBERS_MAX))
        records = self._exec_query(f"""
            MATCH (g) WHERE {self._id_pred('g', node_id)} AND any(l IN labels(g) WHERE l IN $groupers) AND {self._get_security_clause('g')}
            MATCH (g)-[r]->(m) WHERE type(r) IN {_json.dumps(TRAVERSAL_RELATIONSHIPS)} AND m.node_id IS NOT NULL
              AND {self._get_security_clause('m')}
            RETURN DISTINCT m.node_id AS node_id, coalesce(m.name, m.title, m.text, m.url, '') AS name,
                   labels(m) AS labels, m.displayDate AS display_date,
                   CASE WHEN m.tenant_id IN $everyone_tiers THEN m.tenant_id ELSE 'org' END AS tier,
                   coalesce(m.isPresent, false) AS present, coalesce(m.startEpoch, 0) AS start
            ORDER BY present DESC, start DESC, name ASC
            LIMIT $limit""", id=str(node_id), groupers=MEMBER_LIST_LABELS, limit=limit,
            everyone_tiers=list(VISIBLE_TO_EVERYONE_TENANTS),
            **self._security_params()).records
        return [{"node_id": r["node_id"], "name": r["name"], "type": display_type(r["labels"]), "display_date": r["display_date"],
                 "tier": r["tier"]} for r in records]

    def nodes_by_ids(self, node_ids: list) -> dict:
        """The live graph for a shared view (unified shares phase 1): the given nodes the requester may
        see right now (security clause: for a share link, its Permify allowlist + SYSTEM/PUBLIC), with
        their current fields, and the relationships between them. Nothing is read from a stored copy.
        More than NODES_BY_IDS_MAX_IDS (the 500 product cap) ids are refused (TooManyNodeIds, HTTP 413), never cut silently
        (B2); within it ONE call returns every node and every link between them."""
        from schema_guard import NODES_BY_IDS_MAX_IDS
        ids = _bounded_ids(node_ids, NODES_BY_IDS_MAX_IDS)
        if not ids:
            return {"nodes": [], "links": []}
        records = self._exec_query(
            f"MATCH (n) WHERE n.node_id IN $node_ids AND {self._get_security_clause('n')} RETURN n",
            node_ids=ids, **self._security_params()).records
        nodes = self._with_neighbour_counts([self._shared_view_node(rec["n"]) for rec in records])
        return {"nodes": nodes, "links": self._links_between([n["node_id"] for n in nodes])}

    def _shared_view_query(self, count_only: bool = False, hide_private: bool = False) -> str:
        """The level-by-level reach of a set of roots, built ONCE and then counted and paged from the already-bound lists.
        Level 0 = the roots the caller may see; level k = the parts one composition edge below level k-1 that the CALLER may
        see (the security clause applies at every level, so a part made private or revoked prunes its whole subtree, the
        same rule as Permify's parent check and as share_roots.total_nodes), up to SHARE_INHERITANCE_MAX_DEPTH. Each level is
        one UNWIND + MATCH from the bound nodes of the previous level (no variable-length pattern, no path variable, no
        scan per level): cost grows with distinct nodes, not paths. Then two CALL subqueries read the bound lists: a
        count-only pass (`total`) and a page pass (ORDER BY level, LIMIT before collect: never more than the cap is
        collected). count_only returns just `total` (share_roots). hide_private adds the recipient-equivalent rule the sharer's
        internal clause lacks: nodes with a label in domain_registry.PRIVATE_LABELS (notes, drafts, salary, reviews...) are
        not counted at ANY level, roots included, and their subtrees are pruned. A node a user marked private only in Permify
        (`is_private` is a Permify attribute, not a graph property) is invisible to Neo4j and is still counted, so for the
        sharer's preview the result is an UPPER BOUND on what the recipient sees; the recipient's own shared_view is exact."""
        from schema_guard import COMPOSITION_RELATIONSHIPS, SHARE_INHERITANCE_MAX_DEPTH
        rels = "|".join(COMPOSITION_RELATIONSHIPS)
        sec = self._get_security_clause
        depth = SHARE_INHERITANCE_MAX_DEPTH
        private = lambda v: (f" AND NOT any(l IN labels({v}) WHERE l IN $private_labels)" if hide_private else "")
        q = f"MATCH (r) WHERE r.node_id IN $roots AND {sec('r')}{private('r')} WITH collect(DISTINCT r) AS l0 "   # unlabelled id lookup, as nodes_by_ids
        for k in range(1, depth + 1):
            q += (f"CALL (l{k - 1}) {{ UNWIND l{k - 1} AS a OPTIONAL MATCH (a)-[:{rels}]->(c) "
                  f"WHERE c.node_id IS NOT NULL AND {sec('c')}{private('c')} RETURN collect(DISTINCT c) AS l{k} }} ")
        scope = ", ".join(f"l{i}" for i in range(depth + 1))
        union = " + ".join(f"[x IN l{i} | {{d: x, lvl: {i}}}]" for i in range(depth + 1))
        distinct = f"UNWIND ({union}) AS e WITH e.d AS d, min(e.lvl) AS lvl "
        q += f"CALL ({scope}) {{ {distinct}RETURN count(*) AS total }} "
        if count_only:
            return q + "RETURN total"
        q += (f"CALL ({scope}) {{ {distinct}WITH d, lvl "
              "ORDER BY lvl ASC, coalesce(d.order, 1000000) ASC, coalesce(d.name, d.title, d.text, '') ASC "
              "LIMIT $limit RETURN collect(d) AS page } ")
        return q + "RETURN total, page"

    def shared_view(self, root_ids: list) -> dict:
        """"Shared with me" Open (design 2026-12-11 Rev 2/3.1): the LIVE reach of a grant's roots as {nodes, links, total,
        capped}. Each root is expanded over composition relations (same expansion and pruning rule as share_roots.total_nodes)
        and the CALLER's security clause applies at every level: a part made private or deleted since sharing is not returned
        together with its subtree, a section added later is. Roots first, then nearest parts first (shallowest level per node,
        `_shared_view_query`), at most SHARED_VIEW_MAX_NODES nodes; `total` (the visible reach) and the page come from ONE
        query that builds the levels once. `capped` is true when total exceeds the cap: never a silent cut.
        More than NODES_BY_IDS_MAX_IDS roots are refused (TooManyNodeIds, 413). Read-only."""
        from schema_guard import NODES_BY_IDS_MAX_IDS, SHARED_VIEW_MAX_NODES
        roots = _bounded_ids(root_ids, NODES_BY_IDS_MAX_IDS)
        if not roots:
            return {"nodes": [], "links": [], "total": 0, "capped": False}
        rec = self._exec_query(self._shared_view_query(), roots=roots, limit=SHARED_VIEW_MAX_NODES,
                               **self._security_params()).records[0]
        nodes = self._with_neighbour_counts([self._shared_view_node(n) for n in rec["page"]])
        total = int(rec["total"])
        return {"nodes": nodes, "links": self._links_between([n["node_id"] for n in nodes]),
                "total": total, "capped": total > SHARED_VIEW_MAX_NODES}

    def close(self):
        """Release this instance. The Neo4j driver is shared by the whole process (get_shared_driver) and stays open."""
        self.driver = None