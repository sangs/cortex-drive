-- D-40 step 3 (security/share-records-authorization-and-expiry-design-2026-12-09.md §3.2): authorization outbox.
-- A share's business rows and the Permify changes it needs are written in ONE transaction; a relay applies the rows
-- to Permify in id order (exact-match, idempotent) and marks them sent. Unsent rows are retried; alerts on age/failures.
CREATE TABLE IF NOT EXISTS authz_outbox (
    id                BIGSERIAL   PRIMARY KEY,
    op                TEXT        NOT NULL CHECK (op IN ('write', 'delete')),
    entity_type       TEXT        NOT NULL,
    entity_id         TEXT        NOT NULL,
    relation          TEXT        NOT NULL,
    subject_type      TEXT        NOT NULL,
    subject_id        TEXT        NOT NULL,
    subject_relation  TEXT        NOT NULL DEFAULT '',
    reason            TEXT        NOT NULL,              -- e.g. 'grant', 'revoke', 'expiry', 'link', 'offboarding'
    ref               TEXT,                              -- grant_id / link_id / assignment_id that caused it
    created_by        TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at           TIMESTAMPTZ,
    attempts          INTEGER     NOT NULL DEFAULT 0,
    last_error        TEXT
);
CREATE INDEX IF NOT EXISTS idx_authz_outbox_unsent ON authz_outbox (id) WHERE sent_at IS NULL;
