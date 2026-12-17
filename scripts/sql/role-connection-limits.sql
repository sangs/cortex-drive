-- Per-role connection ceilings on the shared Cloud SQL instance (budget spec rev 4 s.4, documents/architecture/cloud-sql-budget-check-spec-2026-12-17.md).
-- DAMAGE LIMITING, not the budget: one runaway client cannot take every slot. Ceilings, not allocations: they sum to more than the budget of 20 on purpose.
-- Rule per role (scripts/lib/cloud_sql_budget.py role_limits; a test keeps these numbers equal to the registry scripts/config/cloud-sql-clients.conf):
--   2 x max x k for each service on the role (old + new revision during a rollout) + max x k for each job on the role (a migrate can overlap live + candidate, so it ADDS).
--   cortex-app-user = gateway 2x2x2 (8) + maintenance 1x3 (3) = 11;  permify = 2x1x4 (8) + permify-migrate 2 = 10;  spicedb = 2x1x3 (6) + spicedb-migrate 2 = 8.
-- APPLY ONLY AFTER P1 SIZING (gateway and Permify redeployed at their registry sizes; `cloud_sql_budget.py report` shows steady 14): today the gateway can open
-- 30 connections against a limit of 11, so applying this earlier would lock the live app out.
-- Run by a person as postgres (an operator-session connection, registry row operator-session):
--   dry run (prints the current limits, changes nothing):  psql ... -f scripts/sql/role-connection-limits.sql
--   apply:                                                 psql ... -v apply=1 -f scripts/sql/role-connection-limits.sql
-- Idempotent: ALTER ROLE ... CONNECTION LIMIT n sets the same value again. Reversible: ALTER ROLE <role> CONNECTION LIMIT -1 (unlimited).
-- The Permify database role name is confirmed with \du before applying (it is the user in the PERMIFY_DATABASE_URI secret).
\echo === current limits (rolconnlimit -1 = unlimited) ===
SELECT rolname, rolconnlimit FROM pg_roles WHERE rolname IN ('cortex-app-user', 'permify', 'spicedb') ORDER BY rolname;
\if :{?apply}
ALTER ROLE "cortex-app-user" CONNECTION LIMIT 11;
ALTER ROLE "permify" CONNECTION LIMIT 10;
ALTER ROLE "spicedb" CONNECTION LIMIT 8;
\echo === limits now ===
SELECT rolname, rolconnlimit FROM pg_roles WHERE rolname IN ('cortex-app-user', 'permify', 'spicedb') ORDER BY rolname;
\else
\echo DRY RUN: nothing changed. Re-run with -v apply=1 to set 11 / 10 / 8.
\endif
