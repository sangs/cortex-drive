-- 024: corrects the header of 017 (guest-grouped design 29, 36.4). Revoke and expiry only soft-mark share_links
-- (revoked_at / expires_at), so ON DELETE CASCADE (hard delete only) never fires for them. The copy is removed explicitly:
-- revokeLink -> snapshots.remove, and the sweep step snapshots.removeInactive (tuple-independent: every link has
-- root_node_ids = [] since S3-7). Reads are gated by a join to the active link (readCopy).
COMMENT ON TABLE share_link_snapshots IS
    'Saved copy of a link view (public tiers only). Removed explicitly on revoke (remove) and by the sweep (removeInactive); CASCADE only on a hard delete of the link. Read only through link_snapshots.readCopy.';
