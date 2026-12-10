-- D-40 step 3: dead-letter for the authorization outbox. A row an operator sets aside (after investigating why it can
-- never succeed) stops blocking the queue; it is never deleted, and who/why/when is kept (audit).
ALTER TABLE authz_outbox ADD COLUMN IF NOT EXISTS abandoned_at     TIMESTAMPTZ;
ALTER TABLE authz_outbox ADD COLUMN IF NOT EXISTS abandoned_by     TEXT;
ALTER TABLE authz_outbox ADD COLUMN IF NOT EXISTS abandoned_reason TEXT;
DROP INDEX IF EXISTS idx_authz_outbox_unsent;
CREATE INDEX IF NOT EXISTS idx_authz_outbox_pending ON authz_outbox (id) WHERE sent_at IS NULL AND abandoned_at IS NULL;
