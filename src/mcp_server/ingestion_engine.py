import asyncio
import os
import json
from typing import List, Dict, Any, Optional
from datetime import datetime
from openai import OpenAI
from neo4j_connection import get_driver
from usage_log import record_response, baml_call, ensure_openai_allowed, FEATURE_INGEST_EMBED, FEATURE_EXTRACT  # FinOps (S2-83)
from schema_guard import (
    validate_upsert,
    is_safe_link_url,
    CORTEX_DRIVE_NODES,
    PROJECT_GRAPH_NODES,
    SYSTEM_NODES,
    CORTEX_DRIVE_RELATIONSHIPS,
    PROJECT_GRAPH_RELATIONSHIPS
)
from expert_tools import ExpertTools
import re
from baml_client import b
from baml_client.types import Topic, Concept, Technology, Person, ReferenceLink, Podcast, Episode as BamlEpisode, Relationship

class IngestionEngine:
    """
    CortexDrive Unified Ingestion Engine.
    Consolidates the 10-step legacy ingestion process into a streamlined pipeline.
    """

    def __init__(self, tenant_id: str, visibility: str = None):
        from schema_guard import SOURCE_VISIBILITIES, INGESTION_ENGINE_DEFAULT_VISIBILITY
        self.tenant_id = tenant_id
        # S2-44 / M5-11: who will see what this engine ingests. private = owner + shares only;
        # organization = tenant_viewer on the source root + its entities (sections, blocks, snapshots
        # inherit through parent tuples); public = written in the PUBLIC tier (caller passes
        # tenant_id='PUBLIC'). Default keeps the pre-M5 behaviour for podcast/seed callers.
        self.visibility = visibility or INGESTION_ENGINE_DEFAULT_VISIBILITY
        # Who added the source being ingested (2026-10-28, roles doc): becomes the Permify owner and
        # is stamped as `owner_id` on every node this source creates. Empty = the platform owner
        # (podcast/seed callers). Set by process_web_source / process_document_source.
        self.owner_id = ""
        if self.visibility not in SOURCE_VISIBILITIES:
            raise ValueError(f"unknown visibility {self.visibility!r}")
        self.expert = ExpertTools(tenant_id=tenant_id)
        self.client = OpenAI(api_key=os.environ["OPENAI_API_KEY"])
        self.driver = get_driver()   # the process-wide pool (neo4j_connection, S2-79); never closed here

    def close(self):
        self.expert.close()

    def process_transcript(self, transcript_text: str, episode_metadata: Dict[str, Any]):
        """
        Main entry point for processing a single transcript.
        """
        print(f"Starting ingestion for Episode {episode_metadata.get('number')}...")

        # 1. Schema Validation for Episode
        episode_metadata['tenant_id'] = self.tenant_id
        validated_ep = validate_upsert('Episode', episode_metadata)

        # 2. Upsert Episode Node — returns stable node_id
        ep_node_id = self._upsert_episode(validated_ep)

        # 3. Create Source Metadata Node
        source_data = {
            'tenant_id': self.tenant_id,
            'type': episode_metadata.get('source_type', 'LocalFile'),
            'fileName': episode_metadata.get('fileName', f"episode_{validated_ep.number}.txt"),
            'fileSource': episode_metadata.get('fileSource', f"ep{validated_ep.number}"),
            'ingestedAt': str(datetime.now())
        }
        validated_source = validate_upsert('Source', source_data)

        # 4. Semantic Chunking & Embedding
        chunks = self._create_chunks(transcript_text, validated_ep)

        # 5. LLM Entity Extraction (Graph Transformation)
        entities = self._extract_entities(transcript_text, validated_ep.name)

        # 6. Atomic Upsert of Source, Chunks & Entities — returns new node_ids
        graph_node_ids = self._upsert_graph_data(validated_ep, validated_source, chunks, entities)

        # 6. Metadata Context Injection (Listener & Podcast Hierarchy)
        podcast_title = episode_metadata.get('podcast_title')
        invoked_by = episode_metadata.get('invoked_by')
        meta_node_ids = []
        if podcast_title or invoked_by:
            meta_node_ids = self._upsert_metadata_relationships(validated_ep, podcast_title, invoked_by)

        # 7. Post-Processing Enrichment (GDS, KNN, etc.)
        self._trigger_enrichment(validated_ep)

        # 8. Register all new nodes in Permify (owner + tenant_viewer + parent tuples + privacy attrs)
        all_node_ids = [ep_node_id] + graph_node_ids + meta_node_ids
        self._register_with_permify([nid for nid in all_node_ids if nid])

        print(f"Ingestion complete for Episode {validated_ep.number}.")

    def _upsert_episode(self, ep_node) -> str | None:
        """Upsert episode node, setting node_id on creation. Returns the node_id."""
        query = """
        MERGE (ep:Episode {tenant_id: $tenant_id, number: $number})
        ON CREATE SET ep.node_id = randomUUID()
        SET ep += $props
        RETURN ep.node_id AS node_id
        """
        props = ep_node.dict()
        # Neo4j cannot store dictionaries in properties; serialize the metadata generic store
        if 'metadata' in props and isinstance(props['metadata'], dict):
            props['metadata'] = json.dumps(props['metadata'])

        with self.driver.session() as session:
            result = session.run(query, tenant_id=self.tenant_id, number=ep_node.number, props=props)
            record = result.single()
            return record["node_id"] if record else None

    def _create_chunks(self, text: str, ep_node, chunk_size: int = 1000):
        # Resilient regex for [H:M:S] or [M:S]
        ts_pattern = re.compile(r"\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]")

        words = text.split()
        chunks = []
        for i in range(0, len(words), chunk_size):
            chunk_text = " ".join(words[i:i + chunk_size])
            embedding = self.expert.get_embedding(chunk_text)

            # Extract first timestamp in this chunk
            start_seconds = None
            ts_match = ts_pattern.search(chunk_text)
            if ts_match:
                h_str, m_str, s_str = ts_match.groups()
                h = int(h_str) if h_str else 0
                m = int(m_str)
                s = int(s_str)
                start_seconds = h * 3600 + m * 60 + s

            chunk_data = {
                'tenant_id': self.tenant_id,
                'text': chunk_text,
                'embedding': embedding,
                'order': len(chunks) + 1,
                'startTime': start_seconds
            }
            chunks.append(validate_upsert('Chunk', chunk_data))

            # Post-process: Set endTime for the PREVIOUS chunk if we just found a startTime
            if len(chunks) > 1 and start_seconds is not None:
                chunks[-2].endTime = start_seconds

        return chunks

    def _extract_entities(self, text: str, episode_title: str):
        """
        Extract Topics, Concepts, and Technologies from text using BAML.
        """
        print(f"Extracting strictly constrained entities for tenant {self.tenant_id} using BAML...")

        # Use BAML client for structured extraction
        extracted = baml_call(FEATURE_EXTRACT, b.ExtractGraph, transcript=text, episode_title=episode_title)

        # Convert BAML types to LangChain-compatible Document-like graph structure
        # (or directly to a format we can upsert)
        # For now, let's keep the return type meaningful for _upsert_graph_data

        return extracted

    def _upsert_graph_data(self, ep, source, chunks, extraction) -> list[str | None]:
        """Upsert source, chunks, and entities. Returns list of node_ids created."""
        node_ids: list[str | None] = []

        with self.driver.session() as session:
            # 1. Upsert Source Node
            query_source = """
            MATCH (ep:Episode {tenant_id: $tenant_id, number: $ep_num})
            MERGE (s:Source {tenant_id: $tenant_id, fileName: $fileName})
            ON CREATE SET s.node_id = randomUUID(), s.type = $type, s.fileSource = $fileSource, s.ingestedAt = $ingestedAt
            MERGE (ep)-[:HAS_SOURCE]->(s)
            RETURN s.node_id AS node_id
            """
            result = session.run(query_source,
                tenant_id=self.tenant_id, ep_num=ep.number,
                fileName=source.fileName, type=source.type,
                fileSource=source.fileSource, ingestedAt=source.ingestedAt
            )
            record = result.single()
            node_ids.append(record["node_id"] if record else None)

            # 2. Upsert Chunks
            for chunk in chunks:
                query_chunk = """
                MATCH (s:Source {tenant_id: $tenant_id, fileName: $fileName})
                MERGE (c:Chunk {tenant_id: $tenant_id, order: $order, embedding: $embedding})
                ON CREATE SET c.node_id = randomUUID()
                SET c.text = $text, c.startTime = $startTime, c.endTime = $endTime
                MERGE (s)-[:CONTAINS]->(c)
                MERGE (c)-[:BELONGS_TO_SOURCE]->(s)
                RETURN c.node_id AS node_id
                """
                result = session.run(query_chunk,
                    tenant_id=self.tenant_id,
                    fileName=source.fileName,
                    order=chunk.order,
                    text=chunk.text,
                    embedding=chunk.embedding,
                    startTime=chunk.startTime,
                    endTime=chunk.endTime
                )
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # 3. Upsert BAML Extractions
            entity_ids = self._upsert_baml_entities(ep, extraction)
            node_ids.extend(entity_ids)

        return node_ids

    def _upsert_baml_entities(self, ep, extraction) -> list[str | None]:
        """
        Surgically upsert BAML-extracted entities and link them to the episode.
        Returns list of node_ids for newly created nodes.
        """
        node_ids: list[str | None] = []

        with self.driver.session() as session:
            # 1. Upsert Podcasts and Episodes (if any metadata was extracted/clarified)
            for podcast in extraction.podcasts:
                query = """
                MERGE (p:Podcast {tenant_id: $tenant_id, title: $title})
                ON CREATE SET p.node_id = randomUUID()
                RETURN p.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, title=podcast.title)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            for b_ep in extraction.episodes:
                query = """
                MERGE (ep:Episode {tenant_id: $tenant_id, number: $number})
                ON CREATE SET ep.node_id = randomUUID(), ep.name = $name, ep.description = $description
                RETURN ep.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, number=b_ep.number, name=b_ep.name, description=b_ep.description)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # 2. Upsert Nodes (Topics, Concepts, Tech, People, Links)
            # Topics
            for topic in extraction.topics:
                query = """
                MATCH (ep:Episode {tenant_id: $tenant_id, number: $ep_num})
                MERGE (t:Topic {tenant_id: $tenant_id, name: $name})
                ON CREATE SET t.node_id = randomUUID(), t.description = $description
                MERGE (ep)-[:HAS_TOPIC]->(t)
                MERGE (t)-[:COVERED_BY_EPISODE]->(ep)
                RETURN t.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, ep_num=ep.number, name=topic.name, description=topic.description)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # Concepts (Independent nodes; linkage handled by relationships)
            for concept in extraction.concepts:
                query = """
                MERGE (c:Concept {tenant_id: $tenant_id, name: $name})
                ON CREATE SET c.node_id = randomUUID(), c.description = $description
                RETURN c.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, name=concept.name, description=concept.description)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # Technologies (Independent nodes; linkage handled by relationships)
            for tech in extraction.technologies:
                query = """
                MERGE (t:Technology {tenant_id: $tenant_id, name: $name})
                ON CREATE SET t.node_id = randomUUID(), t.description = $description
                RETURN t.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, name=tech.name, description=tech.description)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # People
            for person in extraction.people:
                query = """
                MATCH (ep:Episode {tenant_id: $tenant_id, number: $ep_num})
                MERGE (p:Person {tenant_id: $tenant_id, name: $name})
                ON CREATE SET p.node_id = randomUUID()
                WITH ep, p
                CALL apoc.do.when(
                    coalesce($role, "") = "Guest",
                    'MERGE (p)-[:GUEST_ON]->(ep)',
                    'MERGE (p)-[:MENTIONED]->(ep)',
                    {p:p, ep:ep}
                ) YIELD value
                RETURN p.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, ep_num=ep.number, name=person.name, role=person.role)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # ReferenceLinks
            for link in self._http_links(extraction.links):
                query = """
                MATCH (ep:Episode {tenant_id: $tenant_id, number: $ep_num})
                MERGE (l:ReferenceLink {tenant_id: $tenant_id, url: $url})
                ON CREATE SET l.node_id = randomUUID(), l.text = $text
                MERGE (ep)-[:HAS_REFERENCE]->(l)
                RETURN l.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, ep_num=ep.number, url=link.url, text=link.text)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # 3. Dynamic Relationship Linking
            for rel in extraction.relationships:
                # We use a generic merge for relationships between entities
                # This requires finding the nodes by name first
                # We assume nodes are either Topic, Concept, Technology, or Person
                query = f"""
                MATCH (s {{tenant_id: $tenant_id}}) WHERE (s:Person OR s:Topic OR s:Concept OR s:Technology OR s:Episode OR s:Podcast) AND (s.name = $src OR s.title = $src)
                MATCH (t {{tenant_id: $tenant_id}}) WHERE (t:Person OR t:Topic OR t:Concept OR t:Technology OR t:Episode OR t:Podcast) AND (t.name = $target OR t.title = $target)
                MERGE (s)-[r:{rel.relationship_type.name}]->(t)
                """
                session.run(query, tenant_id=self.tenant_id, src=rel.source_node, target=rel.target_node)

        return node_ids

    def _upsert_metadata_relationships(self, ep, podcast_title: str, invoked_by: str) -> list[str | None]:
        """
        Implicitly maps the Podcast parent edge and connects the invoking User
        (listener) to the Episode using structural audience relationships.
        Returns node_ids for any newly created nodes.
        """
        print(f"Injecting metadata contexts for Episode {ep.number}...")
        node_ids: list[str | None] = []

        with self.driver.session() as session:
            # Connect Podcast -> Episode
            if podcast_title:
                query = """
                MATCH (ep:Episode {tenant_id: $tenant_id, number: $ep_num})
                MERGE (pod:Podcast {tenant_id: $tenant_id, title: $title})
                ON CREATE SET pod.node_id = randomUUID(), pod.id = $title
                MERGE (pod)-[:HAS_EPISODE]->(ep)
                RETURN pod.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, ep_num=ep.number, title=podcast_title)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # Connect Invoking Person -> Podcast & Episode
            if invoked_by:
                query = """
                MATCH (ep:Episode {tenant_id: $tenant_id, number: $ep_num})
                MERGE (person:Person {tenant_id: $tenant_id, name: $invoker})
                ON CREATE SET person.node_id = randomUUID(), person.role = 'Listener'
                MERGE (person)-[:LISTENS_TO_EPISODE]->(ep)
                MERGE (person)-[:LEARNING_FROM]->(ep)
                WITH ep, person
                OPTIONAL MATCH (pod:Podcast)-[:HAS_EPISODE]->(ep)
                FOREACH (p IN CASE WHEN pod IS NOT NULL THEN [pod] ELSE [] END |
                    MERGE (person)-[:LISTENS_TO]->(p)
                    MERGE (person)-[:SUBSCRIBES_TO]->(p)
                )
                RETURN person.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, ep_num=ep.number, invoker=invoked_by)
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

        return node_ids

    @staticmethod
    def _http_links(links) -> list:
        """A7-M3: keep only links with an absolute http(s) URL (schema_guard.is_safe_link_url); every dropped link is
        logged, never stored — a stored javascript:/data: URL would be rendered as a clickable link."""
        kept = []
        for link in links or []:
            if is_safe_link_url(getattr(link, 'url', None)):
                kept.append(link)
            else:
                print(f"[ingestion] ReferenceLink dropped (URL scheme not allowed: {str(getattr(link, 'url', ''))[:80]!r})")
        return kept

    def _owner_or_none(self) -> Optional[str]:
        """`owner_id` for nodes this run creates (None when the platform owner's pipelines run)."""
        return self.owner_id or None

    def _stamp_owner(self, node_ids: list) -> None:
        """Stamp `owner_id` on structure nodes this run just created (snapshot, sections, blocks), so the
        platform owner's tenant fallback can't reach another user's Private source (roles doc §4)."""
        ids = [i for i in node_ids if i]
        if not self.owner_id or not ids:
            return
        with self.driver.session() as session:
            session.run("MATCH (n) WHERE n.node_id IN $ids AND n.tenant_id = $tenant_id SET n.owner_id = $owner_id",
                        ids=ids, tenant_id=self.tenant_id, owner_id=self.owner_id)

    def _source_owner_id(self, source_node_id: str) -> str:
        """The `owner_id` of a source node (who added it), or '' if unset."""
        with self.driver.session() as session:
            rec = session.run("MATCH (d {tenant_id: $tenant_id, node_id: $id}) RETURN d.owner_id AS owner_id",
                              tenant_id=self.tenant_id, id=source_node_id).single()
        return (rec and rec["owner_id"]) or ""

    def _register_with_permify(self, node_ids: list[str], tenant_wide_ids: list[str] = None) -> None:
        """Register newly ingested nodes in Permify. Idempotent — existing tuples are no-ops.

        Writes per node: owner tuple. tenant_viewer (organization-wide) only when this engine's
        visibility is `organization`, and then only on `tenant_wide_ids` (the source root + entities;
        default: every node, the pre-M5 behaviour). Nothing for the PUBLIC tier (it bypasses Permify).
        Writes per composition edge: parent tuple (child.parent = parent_node).
        Writes per PreparatoryNote: is_private=true attribute.
        """
        from schema_guard import PUBLIC_TENANT_ID, SOURCE_VISIBILITY_ORGANIZATION
        if self.tenant_id == PUBLIC_TENANT_ID:
            return
        import authz_engine
        if not authz_engine.configured():   # either engine, per AUTHZ_ENGINE_MODE (not a Permify env var)
            if not os.environ.get("TEST_TENANT"):   # test tenants never write tuples by design (worker pops the engine URLs)
                msg = (f"[AUTHZ] ALERT authorization engine not configured: {len(node_ids)} node(s) of tenant {self.tenant_id} "
                       "were NOT registered (no owner/parent/tier/lock tuples); they are invisible to non-owners until backfilled")
                print(msg)
                import logging
                logging.getLogger(__name__).error(msg)
            return
        authz_engine.init_from_env()
        org_wide = set(node_ids if tenant_wide_ids is None else tenant_wide_ids) \
            if self.visibility == SOURCE_VISIBILITY_ORGANIZATION else set()
        owner_sub = self.owner_id or os.environ.get("OWNER_USER_ID", "")
        if not owner_sub:
            print("[ingestion] no owner (OWNER_USER_ID not set) — skipping authorization registration")
            return

        import sys
        sys.path.insert(0, os.path.dirname(__file__))
        from authz_engine import register_nodes
        from schema_guard import COMPOSITION_RELATIONSHIPS

        # Fetch node labels and composition edges for the new node_ids
        node_labels, composition_edges, private_node_ids = self._fetch_node_metadata(node_ids)

        async def _register_all():
            await register_nodes(owner_sub, node_ids, org_wide_ids=org_wide, tenant_org_id=self.tenant_id,
                                 parent_edges=composition_edges, locked_ids=private_node_ids)

        try:
            asyncio.run(_register_all())
            print(f"[ingestion] Registered {len(node_ids)} node(s), "
                  f"{len(composition_edges)} parent tuple(s), "
                  f"{len(private_node_ids)} privacy attribute(s) in the authorization engine.")
        except RuntimeError as e:
            print(f"[ingestion] Authorization registration skipped — event loop conflict: {e}")
            return

        try:
            import redis as redis_lib
            _r = redis_lib.Redis.from_url(
                os.environ.get("REDIS_URL", "redis://localhost:6379"),
                decode_responses=True,
                socket_connect_timeout=1,
                socket_timeout=1,
            )
            _r.incr(f"perm_version:{self.tenant_id}")
            print(f"[ingestion] Incremented perm_version for tenant {self.tenant_id}.")
        except Exception as e:
            print(f"[ingestion] perm_version increment failed (non-fatal): {e}")

    def _fetch_node_metadata(
        self, node_ids: list[str]
    ) -> tuple[dict[str, list[str]], list[tuple[str, str]], list[str]]:
        """Query Neo4j for labels, composition edges, and private nodes among new node_ids.

        Returns:
          node_labels: {node_id: [label, ...]}
          composition_edges: [(parent_id, child_id), ...]  — edges to write as parent tuples
          private_node_ids: [node_id, ...]  — PreparatoryNote nodes needing is_private=true
        """
        from schema_guard import COMPOSITION_RELATIONSHIPS
        ids = [nid for nid in node_ids if nid]
        if not ids:
            return {}, [], []

        rel_pattern = "|".join(COMPOSITION_RELATIONSHIPS)
        query = f"""
            UNWIND $ids AS nid
            MATCH (n {{node_id: nid}})
            OPTIONAL MATCH (n)-[r:{rel_pattern}]->(child)
            WHERE child.node_id IS NOT NULL
              AND NOT child.tenant_id IN ['SYSTEM', 'PUBLIC']
            RETURN n.node_id AS node_id, labels(n) AS node_labels,
                   child.node_id AS child_id
        """
        node_labels: dict[str, list[str]] = {}
        composition_edges: list[tuple[str, str]] = []
        private_node_ids: list[str] = []

        with self.driver.session() as session:
            for rec in session.run(query, ids=ids):
                nid = rec["node_id"]
                lbls = rec["node_labels"] or []
                node_labels[nid] = lbls
                if "PreparatoryNote" in lbls:
                    private_node_ids.append(nid)
                if rec["child_id"]:
                    composition_edges.append((nid, rec["child_id"]))

        return node_labels, composition_edges, private_node_ids

    def _trigger_enrichment(self, ep):
        # Placeholder for legacy steps 7-10 (GDS projections, KNN scoring)
        print(f"Triggering GDS enrichment for tenant {self.tenant_id}...")
        pass

    def process_web_source(self, url: str, content: str, content_hash: str, owner_id: str, image_urls: Optional[List[str]] = None):
        """
        Main entry point for processing a single web-URL source (Phase A —
        documents/architecture/phase-a-web-url-adapter-design-2026-08-19.md).

        Called by WebUrlAdapter.process_item() only when has_changed() already
        determined this content differs from the current snapshot (or is a first-time
        fetch) — this method always creates a new snapshot, it does not re-check the
        hash itself. Mirrors process_transcript()'s shape (extract -> validate -> write
        -> register in Permify), applied to a WebsiteSource anchor instead of an Episode.
        """
        print(f"Starting web-source ingestion for {url}...")
        self.owner_id = owner_id or ""

        # 1. LLM extraction (title, description, entities, relationships)
        extraction = baml_call(FEATURE_EXTRACT, b.ExtractWebPage, content=content, url=url)

        # 2. Schema Validation for WebsiteSource
        source_data = {
            'tenant_id': self.tenant_id,
            'owner_id': owner_id,
            'source_type': 'website',
            'name': extraction.title,
            'description': extraction.description,
            'uri': url,
            'base_url': url,
            'requires_auth': False,
            'extraction_method': 'trafilatura',
            'visibility': self.visibility,
        }
        validated_source = validate_upsert('WebsiteSource', source_data)

        # 3. Upsert WebsiteSource + create new SourceSnapshot (flip old is_current)
        source_node_id = self._upsert_website_source(validated_source, url, content_hash, image_urls or [])
        snapshot_id = self._current_snapshot_id('WebsiteSource', source_node_id)
        self._stamp_owner([snapshot_id])

        # 4. Upsert extracted entities + relationships, linked to the WebsiteSource and tagged with
        #    this snapshot (S2-30).
        from schema_guard import WEB_ENTITY_RELATIONSHIPS, WEB_ENTITY_LABELS
        previously_linked = self._linked_entity_ids('WebsiteSource', source_node_id, WEB_ENTITY_RELATIONSHIPS)
        entity_ids = self._upsert_web_entities(source_node_id, extraction, snapshot_id)

        # 5. Entity lifecycle (S2-30): drop links this revision didn't re-assert (incl. untagged links
        #    from before S2-30), then delete entities left with no relationships, among those this
        #    source used to link and those this run created but never linked. Tenant-only, never SYSTEM.
        removed_links, removed_orphans = self._apply_entity_lifecycle(
            source_node_id, snapshot_id, previously_linked + [i for i in entity_ids if i],
            source_label='WebsiteSource', relationships=WEB_ENTITY_RELATIONSHIPS, entity_labels=WEB_ENTITY_LABELS)
        if removed_links or removed_orphans:
            print(f"Web-source lifecycle for {url}: removed {removed_links} stale link(s), {removed_orphans} orphan(s).")

        # 6. Register in Permify (only nodes that still exist)
        all_node_ids = [source_node_id] + self._existing_node_ids([i for i in entity_ids if i])
        self._register_with_permify([nid for nid in all_node_ids if nid], tenant_wide_ids=all_node_ids)

        print(f"Web-source ingestion complete for {url}.")
        return source_node_id

    def _upsert_website_source(self, source, url: str, content_hash: str, image_urls: List[str]) -> str | None:
        """Upsert the WebsiteSource node (stable identity across snapshots — matched by
        tenant_id + base_url, node_id set only ON CREATE so it never changes across
        re-fetches), create a new SourceSnapshot, and flip any prior current snapshot to
        is_current=false. Returns the WebsiteSource's node_id."""
        props = source.dict()
        if 'metadata' in props and isinstance(props['metadata'], dict):
            props['metadata'] = json.dumps(props['metadata'])
        now = datetime.now().isoformat()

        query = """
        MERGE (s:WebsiteSource {tenant_id: $tenant_id, base_url: $base_url})
        ON CREATE SET s.node_id = randomUUID()
        SET s += $props,
            s.last_synced_at = $now

        WITH s
        OPTIONAL MATCH (s)-[:HAS_SNAPSHOT]->(old:SourceSnapshot {is_current: true})
        SET old.is_current = false

        WITH s
        CREATE (snap:SourceSnapshot {
            tenant_id: $tenant_id,
            content_hash: $content_hash,
            metadata_schema_version: $metadata_schema_version,
            fetched_at: $now,
            is_current: true,
            image_urls: $image_urls
        })
        SET snap.node_id = randomUUID()
        MERGE (s)-[:HAS_SNAPSHOT]->(snap)
        SET s.current_snapshot_id = snap.node_id

        RETURN s.node_id AS node_id
        """
        with self.driver.session() as session:
            result = session.run(
                query,
                tenant_id=self.tenant_id,
                base_url=url,
                props=props,
                now=now,
                content_hash=content_hash,
                metadata_schema_version=source.metadata_schema_version,
                image_urls=image_urls,
            )
            record = result.single()
            return record["node_id"] if record else None

    def _current_snapshot_id(self, source_label: str, source_node_id: str) -> Optional[str]:
        from schema_guard import SOURCE_CONNECTOR_LABELS
        if source_label not in SOURCE_CONNECTOR_LABELS:
            raise ValueError(f"source_label must be one of {SOURCE_CONNECTOR_LABELS}")
        with self.driver.session() as session:
            rec = session.run(f"MATCH (s:{source_label} {{tenant_id: $tenant_id, node_id: $id}}) RETURN s.current_snapshot_id AS sid",
                              tenant_id=self.tenant_id, id=source_node_id).single()
        return rec['sid'] if rec else None

    def _linked_entity_ids(self, source_label: str, source_node_id: str, relationships: list) -> list:
        """node_ids this source links to via `relationships` (before a new revision is written)."""
        from schema_guard import SOURCE_CONNECTOR_LABELS
        if source_label not in SOURCE_CONNECTOR_LABELS:
            raise ValueError(f"source_label must be one of {SOURCE_CONNECTOR_LABELS}")
        with self.driver.session() as session:
            return session.run(
                f"""MATCH (s:{source_label} {{tenant_id: $tenant_id, node_id: $id}})-[r]->(e)
                    WHERE type(r) IN {json.dumps(relationships)}
                    RETURN collect(DISTINCT e.node_id) AS ids""",
                tenant_id=self.tenant_id, id=source_node_id).single()['ids']

    def _existing_node_ids(self, node_ids: list) -> list:
        with self.driver.session() as session:
            return session.run("MATCH (n {tenant_id: $tenant_id}) WHERE n.node_id IN $ids RETURN collect(n.node_id) AS ids",
                               tenant_id=self.tenant_id, ids=node_ids).single()['ids']

    def _upsert_web_entities(self, source_node_id: str, extraction, snapshot_id: Optional[str] = None) -> list[str | None]:
        """Upsert BAML-extracted Concept/Technology/Person/ReferenceLink entities and
        link them to the WebsiteSource node via DISCUSSES/COVERS_TECHNOLOGY/MENTIONS —
        the SAME node types the podcast pipeline already uses (shared ontology backbone,
        the mechanism cross-domain bridge discovery already traverses), just a different
        anchor and a Phase-A-scoped relationship set (WebRelationshipType) instead of the
        podcast-specific RelationshipType. Returns list of node_ids for newly created
        nodes."""
        node_ids: list[str | None] = []

        with self.driver.session() as session:
            # Concepts
            for concept in extraction.concepts:
                query = """
                MERGE (c:Concept {tenant_id: $tenant_id, name: $name})
                ON CREATE SET c.node_id = randomUUID(), c.description = $description, c.owner_id = $owner_id
                RETURN c.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, name=concept.name, description=concept.description,
                                     owner_id=self._owner_or_none())
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # Technologies
            for tech in extraction.technologies:
                query = """
                MERGE (t:Technology {tenant_id: $tenant_id, name: $name})
                ON CREATE SET t.node_id = randomUUID(), t.owner_id = $owner_id
                RETURN t.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, name=tech.name, owner_id=self._owner_or_none())
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # People
            for person in extraction.people:
                query = """
                MERGE (p:Person {tenant_id: $tenant_id, name: $name})
                ON CREATE SET p.node_id = randomUUID(), p.role = $role, p.owner_id = $owner_id
                RETURN p.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, name=person.name, role=person.role,
                                     owner_id=self._owner_or_none())
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # ReferenceLinks
            for link in self._http_links(extraction.reference_links):
                query = """
                MATCH (s:WebsiteSource {tenant_id: $tenant_id, node_id: $source_node_id})
                MERGE (l:ReferenceLink {tenant_id: $tenant_id, url: $url})
                ON CREATE SET l.node_id = randomUUID(), l.text = $text, l.owner_id = $owner_id
                MERGE (s)-[r:HAS_REFERENCE]->(l)
                SET r.snapshot_id = $snapshot_id
                RETURN l.node_id AS node_id
                """
                result = session.run(query, tenant_id=self.tenant_id, source_node_id=source_node_id, url=link.url, text=link.text,
                                     snapshot_id=snapshot_id, owner_id=self._owner_or_none())
                record = result.single()
                node_ids.append(record["node_id"] if record else None)

            # Relationships (WebsiteSource -> Concept/Technology/Person)
            for rel in extraction.relationships:
                query = f"""
                MATCH (s:WebsiteSource {{tenant_id: $tenant_id, node_id: $source_node_id}})
                MATCH (t {{tenant_id: $tenant_id}}) WHERE (t:Concept OR t:Technology OR t:Person) AND t.name = $target
                MERGE (s)-[r:{rel.relationship_type.name}]->(t)
                SET r.snapshot_id = $snapshot_id
                """
                session.run(query, tenant_id=self.tenant_id, source_node_id=source_node_id, target=rel.target_node,
                            snapshot_id=snapshot_id)

        return node_ids

    # ------------------------------------------------------------------------------------------
    # Phase B documents (M2) — documents/architecture/phase-b-document-ingestion-build-plan-2026-10-01.md
    # Stage 1 of two-speed ingestion: structure + text entities. Visual blocks are written with
    # description_status='pending'; stage 2 (L2 figure descriptions) arrives in M3'/M4'.
    # ------------------------------------------------------------------------------------------

    def process_document_source(self, *, uri: str, parsed, mime_type: str, content_hash: str,
                                owner_id: str, filename: Optional[str] = None,
                                title_hint: Optional[str] = None, http_etag: Optional[str] = None,
                                http_last_modified: Optional[str] = None) -> Dict[str, Any]:
        """Write one revision of a document: DocumentSource + new SourceSnapshot + Sections +
        ContentBlocks (from the L1 parser's `parsed` ParsedDocument) + BAML entities with
        snapshot-scoped links, grounding, and stale-link/orphan cleanup. Called only when the
        adapter's has_changed() says this content is new. Never parses or fetches."""
        self.owner_id = owner_id or ""
        text = self._document_text(parsed)
        title = title_hint or filename or uri
        extraction = self._extract_document_entities(text, title, self._existing_topic_names())
        source_data = {
            'tenant_id': self.tenant_id, 'owner_id': owner_id, 'source_type': 'document_url',
            'name': extraction.title or title, 'description': extraction.description,
            'uri': uri, 'mime_type': mime_type, 'filename': filename,
            'page_count': getattr(parsed, 'page_count', None),
            'http_etag': http_etag, 'http_last_modified': http_last_modified,
            'visibility': self.visibility,
        }
        validated = validate_upsert('DocumentSource', source_data)
        source_node_id, snapshot_id = self._upsert_document_source(validated, uri, content_hash)
        self._delete_stale_revision_structure(source_node_id, snapshot_id)
        block_ids = self._write_document_structure(source_node_id, snapshot_id, parsed, extraction.title or title)
        entity_ids, previously_linked = self._link_document_entities(source_node_id, snapshot_id, extraction)
        removed_links, removed_orphans = self._apply_entity_lifecycle(source_node_id, snapshot_id, previously_linked)
        grounded = self._ground_entities_to_blocks(source_node_id, snapshot_id)
        # Sections are registered too (before 2026-10-26 they weren't, so blocks had no parent chain to the
        # document). Organization-wide = the document root + its entities; snapshot, sections and blocks
        # inherit through parent tuples, so one toggle on the root changes the whole source.
        section_ids = self._current_section_ids(source_node_id, snapshot_id)
        self._stamp_owner([snapshot_id] + section_ids + block_ids)
        self._register_with_permify([nid for nid in [source_node_id, snapshot_id] + section_ids + block_ids + entity_ids if nid],
                                    tenant_wide_ids=[source_node_id] + [e for e in entity_ids if e])
        return {'source_node_id': source_node_id, 'snapshot_id': snapshot_id, 'blocks': len(block_ids),
                'entities': len(entity_ids), 'grounded_links': grounded,
                'removed_stale_links': removed_links, 'removed_orphans': removed_orphans}

    def pending_visual_blocks(self, source_node_id: str, snapshot_id: str) -> list:
        """Current-revision figure/chart blocks still waiting for an L2 description, in document order."""
        from schema_guard import DESCRIPTION_STATUS_PENDING
        with self.driver.session() as session:
            rows = session.run(
                """MATCH (d:DocumentSource {tenant_id: $tenant_id, node_id: $source_id})-[:HAS_SECTION]->
                         (:Section {revision_id: $snapshot_id})-[:HAS_BLOCK]->(b:ContentBlock)
                   WHERE b.description_status = $pending
                   RETURN b.node_id AS node_id, b.type AS type, b.page AS page, b.bbox AS bbox,
                          b.text AS text, b.section_path AS section_path
                   ORDER BY b.order""",
                tenant_id=self.tenant_id, source_id=source_node_id, snapshot_id=snapshot_id,
                pending=DESCRIPTION_STATUS_PENDING)
            return [r.data() for r in rows]

    def apply_figure_descriptions(self, *, source_node_id: str, snapshot_id: str, title: str,
                                  descriptions: Dict[str, str]) -> Dict[str, Any]:
        """Stage 2 (L2 results → graph): store each description on its block (derived_by=vlm,
        re-embedded with the block text), run L3 on the descriptions, link the new entities to the
        same snapshot with derived_by=vlm, ground them, and register them in Permify. Adds only:
        never runs entity lifecycle, so stage-1 links are untouched. `descriptions` maps
        ContentBlock node_id → description text."""
        from schema_guard import (DESCRIPTION_STATUS_DESCRIBED, DERIVED_BY_VLM, DOCUMENT_EMBEDDING_MODEL,
                                  DOCUMENT_EMBEDDING_BATCH_SIZE, DOCUMENT_DECORATIVE_FIGURE_DESCRIPTION)
        descriptions = {k: v for k, v in descriptions.items() if v and v.strip()}
        if not descriptions:
            return {'described': 0, 'entities': 0, 'grounded_links': 0}
        self.owner_id = self._source_owner_id(source_node_id)
        with self.driver.session() as session:
            texts = {r['id']: r['text'] or '' for r in session.run(
                "MATCH (b:ContentBlock {tenant_id: $tenant_id}) WHERE b.node_id IN $ids RETURN b.node_id AS id, b.text AS text",
                tenant_id=self.tenant_id, ids=list(descriptions))}
        rows = [{'id': bid, 'description': desc, 'embed_text': (texts.get(bid, '') + "\n" + desc).strip()}
                for bid, desc in descriptions.items() if bid in texts]
        for start in range(0, len(rows), DOCUMENT_EMBEDDING_BATCH_SIZE):
            batch = rows[start:start + DOCUMENT_EMBEDDING_BATCH_SIZE]
            ensure_openai_allowed()   # owner's pause (FinOps release 5)
            response = record_response(FEATURE_INGEST_EMBED, self.client.embeddings.create(
                model=DOCUMENT_EMBEDDING_MODEL, input=[r['embed_text'] for r in batch]))
            for r, item in zip(batch, response.data):
                r['embedding'] = item.embedding
        with self.driver.session() as session:
            session.run(
                """UNWIND $rows AS row
                   MATCH (b:ContentBlock {tenant_id: $tenant_id, node_id: row.id, revision_id: $snapshot_id})
                   SET b.description = row.description, b.description_status = $described,
                       b.derived_by = $vlm, b.embedding = row.embedding""",
                rows=[{k: r[k] for k in ('id', 'description', 'embedding')} for r in rows],
                tenant_id=self.tenant_id, snapshot_id=snapshot_id,
                described=DESCRIPTION_STATUS_DESCRIBED, vlm=DERIVED_BY_VLM)
        vision_text = "\n\n".join(f"[figure] {r['description']}" for r in rows
                                   if r['description'] != DOCUMENT_DECORATIVE_FIGURE_DESCRIPTION)
        if not vision_text:
            return {'described': len(rows), 'entities': 0, 'grounded_links': 0}
        extraction = baml_call(FEATURE_EXTRACT, b.ExtractDocumentGraph, parsed_content="", vision_descriptions=vision_text,
                                   document_title=title, existing_topics="(topics are set from the document text)")
        extraction.topics = []                       # document-level topics come from stage 1 only
        extraction = self._ground_extraction(extraction, vision_text)
        entity_ids, _ = self._link_document_entities(source_node_id, snapshot_id, extraction, derived_by=DERIVED_BY_VLM)
        grounded = self._ground_entities_to_blocks(source_node_id, snapshot_id)
        self._register_with_permify([nid for nid in entity_ids if nid], tenant_wide_ids=[nid for nid in entity_ids if nid])
        return {'described': len(rows), 'entities': len([i for i in entity_ids if i]), 'grounded_links': grounded}

    @staticmethod
    def _document_text(parsed) -> str:
        """Document text for L3 extraction, in reading order. Headings as markdown headings;
        visual blocks contribute only their caption/inner text (descriptions come in stage 2)."""
        from schema_guard import VISUAL_CONTENT_BLOCK_TYPES
        lines = []
        for e in parsed.elements:
            if not e.text:
                continue
            if e.type == 'heading':
                lines.append("#" * (min(e.heading_level or 0, 5) + 1) + " " + e.text)
            elif e.type in VISUAL_CONTENT_BLOCK_TYPES:
                lines.append(f"[figure] {e.text}")
            else:
                lines.append(e.text)
        return "\n\n".join(lines)

    def _existing_topic_names(self) -> list:
        """The tenant's Topic names, offered to BAML so documents reuse shared topics."""
        from schema_guard import DOCUMENT_TOPIC_CANDIDATES_LIMIT
        with self.driver.session() as session:
            rows = session.run("MATCH (t:Topic) WHERE t.tenant_id IN [$tenant_id, 'SYSTEM'] "
                               "RETURN DISTINCT t.name AS name ORDER BY name LIMIT $limit",
                               tenant_id=self.tenant_id, limit=DOCUMENT_TOPIC_CANDIDATES_LIMIT)
            return [r["name"] for r in rows if r["name"]]

    @staticmethod
    def _extract_document_entities(text: str, title: str, existing_topics: Optional[list] = None):
        """ExtractDocumentGraph over the text in windows of DOCUMENT_EXTRACTION_WINDOW_CHARS,
        merged by (type, name). One window for typical documents."""
        from schema_guard import DOCUMENT_EXTRACTION_WINDOW_CHARS
        windows = [text[i:i + DOCUMENT_EXTRACTION_WINDOW_CHARS]
                   for i in range(0, max(len(text), 1), DOCUMENT_EXTRACTION_WINDOW_CHARS)] or [""]
        merged = None
        for window in windows:
            part = baml_call(FEATURE_EXTRACT, b.ExtractDocumentGraph, parsed_content=window, vision_descriptions="",
                            document_title=title, existing_topics=", ".join(existing_topics or []) or "(none yet)")
            if merged is None:
                merged = part
                continue
            for field in ('topics', 'concepts', 'technologies', 'people', 'reference_links', 'relationships'):
                existing = getattr(merged, field)
                key = (lambda x: x.url) if field == 'reference_links' else \
                      (lambda x: (x.target_node, x.relationship_type)) if field == 'relationships' else \
                      (lambda x: x.name.lower())
                seen = {key(x) for x in existing}
                existing.extend(x for x in getattr(part, field) if key(x) not in seen)
        from schema_guard import DOCUMENT_MAX_TOPICS
        merged.topics = merged.topics[:DOCUMENT_MAX_TOPICS]
        return IngestionEngine._ground_extraction(merged, text)

    @staticmethod
    def _ground_extraction(extraction, text: str):
        """Deterministic grounding backstop (Invariant 11; the AP-25 lesson that prompts alone don't
        enforce grounding): keep a Person only if the name appears in the text outside email
        addresses and URLs, and a ReferenceLink only if its URL appears in the text (ligatures
        normalized). Concepts/technologies are paraphrased by design, so they aren't filtered."""
        import unicodedata
        normalized = unicodedata.normalize("NFKC", text or "")
        lowered = normalized.lower()
        prose = re.sub(r"\S+@\S+|https?://\S+|www\.\S+", " ", lowered)
        extraction.people = [p for p in extraction.people
                             if p.name and re.search(rf"\b{re.escape(p.name.lower().strip())}\b", prose)]
        def url_present(url: str) -> bool:
            u = unicodedata.normalize("NFKC", url or "").lower().strip().rstrip("/")
            bare = re.sub(r"^https?://", "", u)
            return bool(bare) and bare in lowered
        extraction.reference_links = [l for l in extraction.reference_links if url_present(l.url)]
        return extraction

    def _upsert_document_source(self, source, uri: str, content_hash: str):
        """DocumentSource identity = (tenant_id, uri), node_id set once on create; a new
        SourceSnapshot per revision, flipping the previous current one (WebsiteSource pattern)."""
        props = source.dict()
        if isinstance(props.get('metadata'), dict):
            props['metadata'] = json.dumps(props['metadata'])
        query = """
        MERGE (d:DocumentSource {tenant_id: $tenant_id, uri: $uri})
        ON CREATE SET d.node_id = randomUUID()
        SET d += $props, d.last_synced_at = $now
        WITH d
        OPTIONAL MATCH (d)-[:HAS_SNAPSHOT]->(old:SourceSnapshot {is_current: true})
        SET old.is_current = false
        WITH d
        CREATE (snap:SourceSnapshot {tenant_id: $tenant_id, content_hash: $content_hash,
                                     metadata_schema_version: $schema_version,
                                     fetched_at: $now, is_current: true})
        SET snap.node_id = randomUUID()
        MERGE (d)-[:HAS_SNAPSHOT]->(snap)
        SET d.current_snapshot_id = snap.node_id
        RETURN d.node_id AS source_id, snap.node_id AS snapshot_id
        """
        with self.driver.session() as session:
            rec = session.run(query, tenant_id=self.tenant_id, uri=uri, props=props,
                              now=datetime.now().isoformat(), content_hash=content_hash,
                              schema_version=source.metadata_schema_version).single()
        return rec['source_id'], rec['snapshot_id']

    def _delete_stale_revision_structure(self, source_node_id: str, snapshot_id: str) -> None:
        """Sections and blocks belong to one revision; drop those of earlier revisions."""
        query = """
        MATCH (d:DocumentSource {tenant_id: $tenant_id, node_id: $source_id})-[:HAS_SECTION]->(s:Section)
        WHERE s.revision_id <> $snapshot_id
        OPTIONAL MATCH (s)-[:HAS_BLOCK]->(blk:ContentBlock)
        DETACH DELETE blk, s
        """
        with self.driver.session() as session:
            session.run(query, tenant_id=self.tenant_id, source_id=source_node_id, snapshot_id=snapshot_id)

    def _current_section_ids(self, source_node_id: str, snapshot_id: str) -> list:
        """node_ids of the document's sections in this revision (for Permify registration)."""
        with self.driver.session() as session:
            return [r["id"] for r in session.run(
                "MATCH (d:DocumentSource {tenant_id: $tenant_id, node_id: $source_id})-[:HAS_SECTION]->"
                "(s:Section {revision_id: $snapshot_id}) RETURN s.node_id AS id",
                tenant_id=self.tenant_id, source_id=source_node_id, snapshot_id=snapshot_id) if r["id"]]

    def _write_document_structure(self, source_node_id: str, snapshot_id: str, parsed, title: str) -> list:
        """Sections from the heading hierarchy (a root section holds content before the first
        heading) and one ContentBlock per element, embedded in batches."""
        from schema_guard import (VISUAL_CONTENT_BLOCK_TYPES, DESCRIPTION_STATUS_PENDING,
                                  DERIVED_BY_TEXT, DERIVED_BY_OCR, DOCUMENT_EMBEDDING_BATCH_SIZE,
                                  DOCUMENT_EMBEDDING_MODEL)
        sections = [{'key': 0, 'title': title, 'level': 0, 'order': 0, 'page_start': None}]
        blocks = []
        current = 0
        for order, e in enumerate(parsed.elements):
            if e.type == 'heading' and e.text:
                current = len(sections)
                sections.append({'key': current, 'title': e.text, 'level': e.heading_level or 1,
                                 'order': current, 'page_start': e.page})
            visual = e.type in VISUAL_CONTENT_BLOCK_TYPES
            block = {
                'tenant_id': self.tenant_id, 'type': e.type, 'text': e.text or "", 'order': order,
                'revision_id': snapshot_id, 'page': e.page,
                'bbox': [e.bbox.x0, e.bbox.y0, e.bbox.x1, e.bbox.y1] if e.bbox else None,
                'section_path': list(e.section_path),
                'cells_json': json.dumps(e.cells) if e.cells else None,
                'description_status': DESCRIPTION_STATUS_PENDING if visual else None,
                'derived_by': DERIVED_BY_OCR if (visual and e.text) else DERIVED_BY_TEXT,
            }
            validate_upsert('ContentBlock', block)
            block['section_key'] = current
            blocks.append(block)
        for s in sections:
            validate_upsert('Section', {'tenant_id': self.tenant_id, 'title': s['title'], 'level': s['level'],
                                        'order': s['order'], 'revision_id': snapshot_id, 'page_start': s['page_start']})

        texts = [(i, blk['text']) for i, blk in enumerate(blocks) if blk['text'].strip()]
        for start in range(0, len(texts), DOCUMENT_EMBEDDING_BATCH_SIZE):
            batch = texts[start:start + DOCUMENT_EMBEDDING_BATCH_SIZE]
            ensure_openai_allowed()   # owner's pause (FinOps release 5)
            response = record_response(FEATURE_INGEST_EMBED, self.client.embeddings.create(
                model=DOCUMENT_EMBEDDING_MODEL, input=[t for _, t in batch]))
            for (i, _), item in zip(batch, response.data):
                blocks[i]['embedding'] = item.embedding

        query = """
        MATCH (d:DocumentSource {tenant_id: $tenant_id, node_id: $source_id})
        UNWIND $sections AS sec
        CREATE (s:Section {tenant_id: $tenant_id, title: sec.title, level: sec.level, order: sec.order,
                           revision_id: $snapshot_id, page_start: sec.page_start, section_key: sec.key})
        SET s.node_id = randomUUID()
        MERGE (d)-[:HAS_SECTION]->(s)
        WITH collect(s) AS secs
        UNWIND $blocks AS blk
        WITH blk, [x IN secs WHERE x.section_key = blk.section_key][0] AS sec
        CREATE (b:ContentBlock {tenant_id: blk.tenant_id, type: blk.type, text: blk.text, order: blk.order,
                                revision_id: blk.revision_id, page: blk.page, bbox: blk.bbox,
                                section_path: blk.section_path, cells_json: blk.cells_json,
                                description_status: blk.description_status, derived_by: blk.derived_by,
                                embedding: blk.embedding})
        SET b.node_id = randomUUID()
        MERGE (sec)-[:HAS_BLOCK]->(b)
        RETURN collect(b.node_id) AS block_ids
        """
        for blk in blocks:
            blk.setdefault('embedding', None)
        with self.driver.session() as session:
            rec = session.run(query, tenant_id=self.tenant_id, source_id=source_node_id,
                              snapshot_id=snapshot_id, sections=sections, blocks=blocks).single()
            session.run("MATCH (s:Section {tenant_id: $tenant_id, revision_id: $snapshot_id}) REMOVE s.section_key",
                        tenant_id=self.tenant_id, snapshot_id=snapshot_id)
        return rec['block_ids'] if rec else []

    def _link_document_entities(self, source_node_id: str, snapshot_id: str, extraction, derived_by: str = 'text'):
        """MERGE entities (tenant-scoped, as the website path does) and link them to the source
        with `snapshot_id` on the relationship. Returns (entity node_ids, node_ids linked before
        this revision) — the latter feeds orphan cleanup."""
        from schema_guard import DOCUMENT_ENTITY_RELATIONSHIPS, DOCUMENT_DEFAULT_ENTITY_RELATIONSHIP
        # Link type follows the entity label (deterministic), not the model's relationship guesses.
        entities = [('Topic', t.name, {'description': t.description}) for t in extraction.topics] + \
                   [('Concept', c.name, {'description': c.description}) for c in extraction.concepts] + \
                   [('Technology', t.name, {'description': t.description}) for t in extraction.technologies] + \
                   [('Person', p.name, {'role': p.role}) for p in extraction.people]
        ids = []
        with self.driver.session() as session:
            before = session.run(
                f"""MATCH (d:DocumentSource {{tenant_id: $tenant_id, node_id: $source_id}})-[r]->(e)
                    WHERE type(r) IN {json.dumps(DOCUMENT_ENTITY_RELATIONSHIPS)}
                    RETURN collect(DISTINCT e.node_id) AS ids""",
                tenant_id=self.tenant_id, source_id=source_node_id).single()['ids']
            for label, name, props in entities:
                if not name or not name.strip():
                    continue
                rel = DOCUMENT_DEFAULT_ENTITY_RELATIONSHIP[label]
                rec = session.run(
                    f"""MATCH (d:DocumentSource {{tenant_id: $tenant_id, node_id: $source_id}})
                        MERGE (e:{label} {{tenant_id: $tenant_id, name: $name}})
                        ON CREATE SET e.node_id = randomUUID(), e += $props, e.owner_id = $owner_id
                        MERGE (d)-[r:{rel}]->(e)
                        SET r.snapshot_id = $snapshot_id, r.derived_by = coalesce(r.derived_by, $derived_by)
                        RETURN e.node_id AS id""",
                    tenant_id=self.tenant_id, source_id=source_node_id, name=name.strip(),
                    props={k: v for k, v in props.items() if v is not None}, snapshot_id=snapshot_id,
                    derived_by=derived_by, owner_id=self._owner_or_none()).single()
                ids.append(rec['id'] if rec else None)
            for link in self._http_links(extraction.reference_links):
                rec = session.run(
                    """MATCH (d:DocumentSource {tenant_id: $tenant_id, node_id: $source_id})
                       MERGE (l:ReferenceLink {tenant_id: $tenant_id, url: $url})
                       ON CREATE SET l.node_id = randomUUID(), l.text = $text, l.owner_id = $owner_id
                       MERGE (d)-[r:HAS_REFERENCE]->(l)
                       SET r.snapshot_id = $snapshot_id, r.derived_by = coalesce(r.derived_by, $derived_by)
                       RETURN l.node_id AS id""",
                    tenant_id=self.tenant_id, source_id=source_node_id, url=link.url, text=link.text,
                    snapshot_id=snapshot_id, derived_by=derived_by, owner_id=self._owner_or_none()).single()
                ids.append(rec['id'] if rec else None)
        return ids, before

    def _apply_entity_lifecycle(self, source_node_id: str, snapshot_id: str, previously_linked: list,
                                source_label: str = 'DocumentSource', relationships: Optional[list] = None,
                                entity_labels: Optional[list] = None):
        """Delete this source's entity links that the current revision didn't re-assert, then
        remove entities left with no relationships at all — only among `previously_linked`, only in
        this tenant (never SYSTEM primitives, Invariant 9). Shared by documents (defaults) and
        websites (S2-30: source_label='WebsiteSource' with the WEB_ENTITY_* constants)."""
        from schema_guard import DOCUMENT_ENTITY_RELATIONSHIPS, DOCUMENT_ENTITY_LABELS, SOURCE_CONNECTOR_LABELS
        if source_label not in SOURCE_CONNECTOR_LABELS:
            raise ValueError(f"source_label must be one of {SOURCE_CONNECTOR_LABELS}")
        relationships = relationships or DOCUMENT_ENTITY_RELATIONSHIPS
        entity_labels = entity_labels or DOCUMENT_ENTITY_LABELS
        with self.driver.session() as session:
            removed = session.run(
                f"""MATCH (d:{source_label} {{tenant_id: $tenant_id, node_id: $source_id}})-[r]->(e)
                    WHERE type(r) IN {json.dumps(relationships)}
                      AND coalesce(r.snapshot_id, '') <> $snapshot_id
                    DELETE r
                    RETURN count(r) AS n""",
                tenant_id=self.tenant_id, source_id=source_node_id, snapshot_id=snapshot_id).single()['n']
            orphans = session.run(
                f"""MATCH (e)
                    WHERE e.node_id IN $ids AND e.tenant_id = $tenant_id
                      AND any(l IN labels(e) WHERE l IN {json.dumps(entity_labels)})
                      AND NOT (e)--()
                    DELETE e
                    RETURN count(e) AS n""",
                tenant_id=self.tenant_id, ids=previously_linked or []).single()['n']
        return removed, orphans

    def _ground_entities_to_blocks(self, source_node_id: str, snapshot_id: str) -> int:
        """Deterministic grounding (pipeline doc §9.1): link each current block to the entities
        whose names appear in its text (case-insensitive). No LLM call."""
        from schema_guard import DOCUMENT_GROUNDING_MIN_NAME_CHARS, DOCUMENT_GROUNDED_RELATIONSHIPS
        query = f"""
        MATCH (d:DocumentSource {{tenant_id: $tenant_id, node_id: $source_id}})-[r]->(e)
        WHERE type(r) IN {json.dumps(DOCUMENT_GROUNDED_RELATIONSHIPS)}
          AND r.snapshot_id = $snapshot_id AND size(e.name) >= $min_chars
        WITH d, collect(DISTINCT e) AS ents
        MATCH (d)-[:HAS_SECTION]->(:Section {{revision_id: $snapshot_id}})-[:HAS_BLOCK]->(b:ContentBlock)
        UNWIND ents AS e
        WITH b, e WHERE toLower(coalesce(b.text, '') + ' ' + coalesce(b.description, '')) CONTAINS toLower(e.name)
        MERGE (b)-[:GROUNDED_TO]->(e)
        RETURN count(*) AS n
        """
        with self.driver.session() as session:
            rec = session.run(query, tenant_id=self.tenant_id, source_id=source_node_id,
                              snapshot_id=snapshot_id, min_chars=DOCUMENT_GROUNDING_MIN_NAME_CHARS).single()
        return rec['n'] if rec else 0
