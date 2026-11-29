-- Owning component: operational-store (schema policy; forward-only; idempotent: ALTER POLICY replaces the check).
-- Restores the bound on policy."grant".actions that registry_first_party_insert lost.
-- 0222_grant_actions.sql added `actions IS NULL OR (cardinality(actions) <= 100 AND no NULL element)`
-- to the insert check. Migrations run in plain filename order, so 0222_grant_actions.sql runs BEFORE
-- 0222_web_reach_tools.sql, which redefined the policy from 0188 without that clause, and
-- 0241_ask_user_tool.sql copied that version. A migrated database therefore accepts an insert by
-- registry_service with a NULL element or any number of actions, while the UPDATE policy of 0222
-- (registry_first_party_update) still bounds the same column.
-- This is the check of 0241_ask_user_tool.sql plus the clause of 0222_grant_actions.sql. Nothing
-- else changes: same name, same RESTRICTIVE kind, same role, same tool list.
SET LOCAL lock_timeout = '5s';

ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL
    AND (actions IS NULL OR (cardinality(actions) <= 100 AND array_position(actions, NULL) IS NULL)));
