-- REQUIRED P1 STEP (run once, by a person, after provision.sh --apply and BEFORE the first `spicedb migrate head`).
-- Why: a database user created through the Cloud SQL API / gcloud is made a member of cloudsqlsuperuser, which on this SHARED instance can reach
-- the application and Permify databases. The admin API cannot create a user without that role, so it is removed here, and the user is made the
-- owner of its own database only (the owner can create tables in `spicedb`, which `migrate head` needs).
-- Run as the postgres user, e.g.:  gcloud sql connect <instance> --user=postgres --database=postgres   (interactive; the scripts cannot do it)
GRANT spicedb TO postgres;                       -- PG15: changing an owner needs membership of the new owner role
ALTER DATABASE spicedb OWNER TO spicedb;
REVOKE spicedb FROM postgres;
REVOKE cloudsqlsuperuser FROM spicedb;
ALTER ROLE spicedb NOCREATEROLE NOCREATEDB;       -- the Admin API user may also carry createrole/createdb; it needs neither
-- Optional, only after listing which user each other database needs (do NOT run blindly: it would lock out their owners):
--   REVOKE CONNECT ON DATABASE <other db> FROM PUBLIC;  GRANT CONNECT ON DATABASE <other db> TO <its user>;
-- Checks (run as postgres, then connect as spicedb with its password):
--   \du spicedb                       -> must NOT list cloudsqlsuperuser, Create role or Create DB (attributes column shows neither)
--   SELECT rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname='spicedb';  -> f | f
--   SELECT pg_has_role('spicedb','cloudsqlsuperuser','member');  -> f
--   \c cortexdrive_app spicedb        -> SELECT * FROM share_grants LIMIT 1;  must FAIL with "permission denied"
--   \c permify spicedb                -> any SELECT on a Permify table must FAIL with "permission denied"
