-- Owning component: operational-store (what the Policy Guard may read about a branch's dev gate;
-- additive, idempotent).
-- The Guard's role has no read on runtime.dev_agent_setting, runtime.plan or runtime.plan_gate
-- (0177, 0198), so it gets these three answers instead. Each is SECURITY DEFINER, owned by
-- runtime_owner and executable by policy_owner only (as policy.task_sub_agent, 0190).
-- 1. policy.dev_agent_gate(agent): the agent's require_gate and force_with_lease; one row
--    (false, false) without a setting row.
-- 2. policy.dev_branch_gate(agent, repo key, branch, fold case): the newest plan of the user (of
--    any of the user's agents) on that repo key and branch whose status is not 'abandoned', with
--    its gate. `required` is the calling agent's setting OR the setting of the agent of any
--    non-abandoned plan of the user on that key and branch. Without a matching plan: one row with
--    NULL plan fields. A stored 'passed' reads 'stale' unless the plan is ready_to_ship or shipped.
-- 3. policy.dev_any_gate(): whether any agent of the user requires the gate.
-- The user is never an argument: every function takes it from app.user_id and filters every
-- table by it. With no user, the table functions return no row and dev_any_gate returns NULL;
-- the Guard treats that as an error, never as "not required".
-- Every function is SET search_path = pg_catalog, runtime, public, pg_temp: pg_temp last, so no
-- temporary object a caller creates can shadow a name inside a SECURITY DEFINER body, and every
-- table and type is named schema-qualified anyway; built-ins resolve in pg_catalog, which comes
-- first. Previous-release pods never call these functions, so they keep working.

DROP FUNCTION IF EXISTS policy.dev_agent_gate(text);
CREATE FUNCTION policy.dev_agent_gate(p_agent_id text)
RETURNS TABLE (require_gate boolean, force_with_lease boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  SELECT coalesce(s.require_gate, false), coalesce(s.force_with_lease, false)
  FROM (SELECT current_setting('app.user_id', true) AS u) me
  LEFT JOIN runtime.dev_agent_setting s
    ON s.user_id = me.u AND s.agent_id = p_agent_id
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
    SELECT EXISTS (
      SELECT 1 FROM runtime.dev_agent_setting s, me
      WHERE s.user_id = me.u
        AND s.require_gate
        AND (s.agent_id = p_agent_id OR s.agent_id IN (SELECT agent_id FROM plans))
    ) AS required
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
    ELSE EXISTS (SELECT 1 FROM runtime.dev_agent_setting s
                 WHERE s.user_id = me.u AND s.require_gate) END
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
