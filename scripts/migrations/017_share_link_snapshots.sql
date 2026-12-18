-- 017: saved copy of a share link's view, served while Neo4j is paused (guest-access design 2026-12-01 §5; D-21).
-- documents/security/guest-access-design-2026-12-01.md
--
-- Holds only what a guest of that link may see (nodes and links of the link's view, grouper members), never notes,
-- emails or embeddings. Deleted with the link (ON DELETE CASCADE) and on revoke (utils/link_snapshots.js), so it
-- never outlives the link (AP-31). One row per link, replaced on refresh. Size: <= 300 nodes per link.

CREATE TABLE IF NOT EXISTS share_link_snapshots (
    link_id      UUID        PRIMARY KEY REFERENCES share_links (link_id) ON DELETE CASCADE,
    graph        JSONB       NOT NULL,                 -- { nodes, links } as the link saw them
    members      JSONB       NOT NULL DEFAULT '{}'::jsonb,   -- grouper node_id → [{ node_id, name, type, display_date }]
    node_count   INTEGER     NOT NULL,
    captured_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
