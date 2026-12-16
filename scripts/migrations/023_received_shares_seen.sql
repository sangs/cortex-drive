-- 023: "Shared with me" badge state (design shared-with-me-view-design-2026-12-11 Revision 3.1, point 3).
-- One row per user per organization: when that user last opened Settings -> Sharing & Access -> "Shared with me".
-- "N new" on the Sharing & Access link = active, unexpired received grants with share_grants.issued_at later than last_seen_at
-- (no row = every active received grant counts as new). Written only by POST /api/share/received/seen from the verified
-- token's id (AP-23), never from a body or header. Application state, not authorization (Permify is untouched).
-- Removal path (AP-31 style): utils/offboarding.js deletes the row with the person (scoped by org when removing from one
-- organization; a missing table is logged as an ALERT and never stops a revoke). Idempotent like 016-021.
-- DEPLOY ORDER: apply this migration BEFORE promoting the gateway. Without it the summary route answers 503 and the badge
-- is hidden; the "Shared with me" tab itself still works.
-- NOT YET APPLIED: the owner runs it (never run from a feature branch).
CREATE TABLE IF NOT EXISTS received_shares_seen (
    user_sub      TEXT         NOT NULL,
    org_id        TEXT         NOT NULL,
    last_seen_at  TIMESTAMPTZ  NOT NULL,
    PRIMARY KEY (user_sub, org_id)
);
