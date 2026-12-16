-- 023: "Shared with me" badge state (design shared-with-me-view-design-2026-12-11 Revision 3.1, point 3).
-- One row per user per organization: the newest arrival (share, assignment or group join) the user had seen on Settings -> Sharing & Access -> "Shared with me" (it only ever moves forward).
-- "N new" on the Sharing & Access link = active, unexpired received grants that reached the user (GREATEST of issued_at,
-- assignment time and, for a group share, the user's group join) after last_seen_at
-- (no row = every active received grant counts as new). Written only by POST /api/share/received/seen from the verified
-- token's id (AP-23); the body carries a timestamp only, never an identity. Application state, not authorization (Permify is untouched).
-- Removal path (AP-31 style): utils/offboarding.js deletes the row with the person (scoped by org when removing from one
-- organization; a missing table is logged as an ALERT and never stops a revoke). Idempotent like 016-021.
-- DEPLOY ORDER: apply this migration BEFORE promoting the gateway. Without it the summary degrades to {new:0, total} (logged) and the
-- badge is hidden; the "Shared with me" tab itself still works.
-- NOT YET APPLIED: the owner runs it (never run from a feature branch).
CREATE TABLE IF NOT EXISTS received_shares_seen (
    user_sub      TEXT         NOT NULL,
    org_id        TEXT         NOT NULL,
    last_seen_at  TIMESTAMPTZ  NOT NULL,
    PRIMARY KEY (user_sub, org_id)
);
