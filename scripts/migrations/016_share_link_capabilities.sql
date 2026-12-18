-- 016: share-link capabilities (guest-access design 2026-12-01 §4; S2-100 A–C; decision D-21).
-- documents/security/guest-access-design-2026-12-01.md
--
-- A link gains per-link switches set by the sharer, e.g. {"expand": true}. link_type 'profile' (the Person root,
-- resolved live) needs no schema change: link_type is TEXT. Additive only: existing links get {} (nothing extra on).

ALTER TABLE share_links ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '{}'::jsonb;
