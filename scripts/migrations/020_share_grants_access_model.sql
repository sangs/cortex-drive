-- D-42 build step 1 (security/graph-view-person-share-roots-design-2026-12-10.md, Build plan): readers first.
-- authz_model says which Permify layout a grant uses: 'legacy' (tuples per access node, today), 'migrating',
-- 'grant_object' (D-45). access_node_ids = the grant's roots (NULL for legacy rows: their access set is derived as
-- today). Every reader of the access set dispatches on authz_model (utils/share_access.js accessNodeIds), so the
-- columns change nothing until a grant is written as 'grant_object'.
ALTER TABLE share_grants ADD COLUMN IF NOT EXISTS authz_model TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE share_grants ADD COLUMN IF NOT EXISTS access_node_ids TEXT[];
DO $$ BEGIN
    ALTER TABLE share_grants ADD CONSTRAINT share_grants_authz_model_check
        CHECK (authz_model IN ('legacy', 'migrating', 'grant_object'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS idx_share_grants_access_node_ids ON share_grants USING GIN (access_node_ids);
