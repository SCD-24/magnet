-- Owning component: operational-store (the Policy Guard's dev gate answers of 0201 read the one
-- settings store runtime.dev_setting (0207); additive, idempotent).
-- Same three functions, signatures, result columns, owner and grants as 0201; only where the
-- settings come from changes. An agent's setting is its agent row, else the user row, else the
-- default (false); the row pick (dev_setting_row, 0207) skips an invalid value, so an invalid
-- agent value falls through to the user row and an invalid user value reads the default.
-- 1. policy.dev_agent_gate(agent): one row (require_gate, force_with_lease), each read by
--    runtime.dev_setting_bool. A text that is not a ULID: (false, false), as before.
-- 2. policy.dev_branch_gate(agent, repo key, branch, fold case): as 0201, but `required` is
--    runtime.agent_requires_gate (0208) of the calling agent OR of the agent of any non-abandoned
--    plan of the user on that key and branch. A calling agent text that is not a ULID counts as an
--    agent without a row (the user row, else false).
-- 3. policy.dev_any_gate(): the user's own require_gate row is true, or any agent row
--    require_gate of the user is true.
-- The user is never an argument: every function takes it from app.user_id and filters every
-- table by it. With no user, the table functions return no row and dev_any_gate returns NULL;
-- the Guard treats that as an error, never as "not required".
-- Every function is SET search_path = pg_catalog, runtime, public, pg_temp: pg_temp last, so no
-- temporary object a caller creates can shadow a name inside a SECURITY DEFINER body, and every
-- table, type and function is named schema-qualified anyway. Reading runtime.dev_setting takes no
-- row lock; this migration replaces functions only and locks no table. Previous-release pods call
-- these functions with the same arguments and get rows of the same shape; the agent settings they
-- write to runtime.dev_agent_setting reach the store through the 0207 mirror.

DROP FUNCTION IF EXISTS policy.dev_agent_gate(text);
CREATE FUNCTION policy.dev_agent_gate(p_agent_id text)
RETURNS TABLE (require_gate boolean, force_with_lease boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  SELECT
    a.id IS NOT NULL
      AND coalesce(runtime.dev_setting_bool(me.u, a.id, NULL, 'require_gate'), false),
    a.id IS NOT NULL
      AND coalesce(runtime.dev_setting_bool(me.u, a.id, NULL, 'force_with_lease'), false)
  FROM (SELECT current_setting('app.user_id', true) AS u) me
  CROSS JOIN (SELECT CASE WHEN p_agent_id ~ '^[0-9A-HJKMNP-TV-Z]{26}$'
                THEN p_agent_id::public.ulid END AS id) a
  WHERE coalesce(me.u, '') <> ''
$$;

DROP FUNCTION IF EXISTS policy.dev_branch_gate(text, text, text, boolean);
CREATE FUNCTION policy.dev_branch_gate(
  p_agent_id text, p_repo_key text, p_branch text, p_fold_case boolean)
RETURNS TABLE (
  plan_id text,
  plan_agent_id text,
  plan_status text,
  base_ref text,
  required boolean,
  gate_state text,
  gate_commit text,
  gate_acked boolean,
  gate_remote_base text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  WITH me AS (
    SELECT current_setting('app.user_id', true) AS u
    WHERE coalesce(current_setting('app.user_id', true), '') <> ''
  ),
  plans AS (
    SELECT p.id, p.agent_id, p.status, p.base_ref, p.updated_at
    FROM runtime.plan p, me
    WHERE p.user_id = me.u
      AND p.status <> 'abandoned'
      AND p.branch = p_branch
      AND CASE WHEN p_fold_case IS TRUE THEN lower(p.repo_key) = lower(p_repo_key)
               ELSE p.repo_key = p_repo_key END
  ),
  newest AS (
    SELECT * FROM plans ORDER BY updated_at DESC, id DESC LIMIT 1
  ),
  req AS (
    SELECT coalesce(runtime.agent_requires_gate(me.u,
        CASE WHEN p_agent_id ~ '^[0-9A-HJKMNP-TV-Z]{26}$' THEN p_agent_id::public.ulid END), false)
      OR EXISTS (SELECT 1 FROM plans
                 WHERE coalesce(runtime.agent_requires_gate(me.u, plans.agent_id), false))
      AS required
    FROM me
  )
  SELECT n.id::text, n.agent_id::text, n.status, n.base_ref, req.required,
    CASE WHEN g.state = 'passed' AND n.status NOT IN ('ready_to_ship', 'shipped') THEN 'stale'
         ELSE g.state END,
    g.commit_sha,
    (g.acked_commit IS NOT NULL AND g.acked_commit = g.commit_sha),
    g.remote_base_sha
  FROM me
  CROSS JOIN req
  LEFT JOIN newest n ON true
  LEFT JOIN runtime.plan_gate g ON g.plan_id = n.id AND g.user_id = me.u
$$;

DROP FUNCTION IF EXISTS policy.dev_any_gate();
CREATE FUNCTION policy.dev_any_gate()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  SELECT CASE WHEN coalesce(me.u, '') = '' THEN NULL
    ELSE EXISTS (SELECT 1 FROM runtime.dev_setting s
                 WHERE s.user_id = me.u AND s.key = 'require_gate'
                   AND s.scope IN ('user', 'agent') AND s.value = 'true'::jsonb) END
  FROM (SELECT current_setting('app.user_id', true) AS u) me
$$;

GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.dev_agent_gate(text) OWNER TO runtime_owner;
ALTER FUNCTION policy.dev_branch_gate(text, text, text, boolean) OWNER TO runtime_owner;
ALTER FUNCTION policy.dev_any_gate() OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.dev_agent_gate(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION policy.dev_branch_gate(text, text, text, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION policy.dev_any_gate() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.dev_agent_gate(text) TO policy_owner;
GRANT EXECUTE ON FUNCTION policy.dev_branch_gate(text, text, text, boolean) TO policy_owner;
GRANT EXECUTE ON FUNCTION policy.dev_any_gate() TO policy_owner;
