-- 021: "This is me" link (design direction-aware-bridges-and-path-questions-design-2026-12-15 §3.2b, owner decisions D-67a, D-68).
-- One Person node per user per organization, set by that user in Settings -> Profile; "my / I / me" in a bridge question
-- means this node. App database only: nothing is ever written to the graph for this link (Invariant 5 spirit).
-- Removal paths (AP-31): the user's DELETE /api/me/person; offboarding (utils/offboarding.js deletes the row, scoped by org
-- when removing from one organization); the resolver re-checks eligibility at every question, so a lost ownership or a
-- deleted node reads as "no link" immediately. Idempotent like 016-020.
-- DEPLOY ORDER: apply this migration BEFORE promoting the gateway. Without it offboarding still revokes (it logs an ALERT for
-- the missing table) but /api/me/person answers 503 and "my" questions get no link.
CREATE TABLE IF NOT EXISTS user_person_link (
    user_sub        TEXT         NOT NULL,
    org_id          TEXT         NOT NULL,
    person_node_id  TEXT         NOT NULL,
    set_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
    PRIMARY KEY (user_sub, org_id)
);
