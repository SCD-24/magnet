-- Tool grants whose actions list is NULL (#837, follow-up to #830 and PR #832).
--
-- Read-only. Must return no rows before a release that includes PR #832 is deployed: since #832 a
-- grant with NULL actions covers no action, so every call of the listed tool is blocked with
-- `action_not_granted`. Migrations 0222 and 0223 backfill the actions of grants whose agent has an
-- active definition; this lists what they left. Deny grants are ignored (they need no actions).
-- Run as a role that bypasses row-level security (policy."grant" is FORCE ROW LEVEL SECURITY):
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/checks/null-grant-actions.sql
SELECT tool_id, count(*) AS grants
  FROM policy."grant"
 WHERE actions IS NULL AND mode <> 'deny'
 GROUP BY tool_id
 ORDER BY tool_id;
