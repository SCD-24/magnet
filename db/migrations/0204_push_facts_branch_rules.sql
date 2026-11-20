-- Owning component: operational-store (what the Policy Guard may read about the plans of a pushed
-- host, and the branch rules of a plan; additive, idempotent).
-- A. Two answers for the Guard, whose role has no read on runtime.plan or runtime.plan_gate (0177,
--    0198). Each is SECURITY DEFINER, owned by runtime_owner and executable by policy_owner only
--    (as the functions of 0201).
--    1. policy.dev_push_plans(agent, host): every plan of the user (of any of the user's agents)
--       that is not abandoned and whose repo key is not local and has the host part (the part
--       before the first '/') lower(host). A host part with ':port' never matches. gate_commit is
--       the commit of the plan's gate only when that gate passed and the plan is ready_to_ship;
--       any other stored pass is stale (0201).
--    2. policy.dev_plan_hosts(agent): the distinct host parts of every plan of the user that is not
--       abandoned and whose repo key is not local.
--    The user is never an argument: both take it from app.user_id and filter every table by it.
--    With no user, both return no row.
-- B. The branch rules of a plan, as a BEFORE trigger on runtime.plan, so that every writer obeys
--    them, including the released ones that are not changed here: plan_create (0179),
--    plan_state's reopen (0184), plan_update_fields (0184), plan_ship_result (0181, 0205) and
--    plan_gate_finish through plan_gate_ship (0199). For a row with a branch:
--    (i)   an update that changes the branch while the plan has a gate row: 'plan_branch_frozen';
--    and for a repo key that is not local:
--    (ii)  the branch is the base ref, both normalised by runtime.plan_ref_norm:
--          'plan_branch_is_base'; tested on insert, when the branch or the base ref changes, when
--          the repo key changes, or when the status moves into a live state;
--    (iii) while the row is live (open, paused, needs_user, ready_to_ship), a live plan of another
--          agent of the same user on the same repo key has the same normalised branch:
--          'plan_branch_taken'; tested on insert and when the status, the branch or the repo key
--          changes. Two plans of one agent on one key already meet plan_one_open (0177).
--    An abandon or a ship result never makes the row live, so neither is refused for a rule the
--    row already broke; a row that breaks a rule is left alone until it is next written so.
-- A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is exactly one code. Previous-release
-- pods name every column they write and meet the same refusals as codes they already map to
-- plan_invalid, so they keep working.
-- Every function is SET search_path = pg_catalog, runtime, public, pg_temp: pg_temp last, so no
-- temporary object a caller creates can shadow a name inside the body, and every table, type and
-- function is named schema-qualified anyway; built-ins resolve in pg_catalog, which comes first.
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
SET LOCAL lock_timeout = '5s';

-- A1. The plans of a pushed host.
DROP FUNCTION IF EXISTS policy.dev_push_plans(text, text);
CREATE FUNCTION policy.dev_push_plans(p_agent_id text, p_host text)
RETURNS TABLE (
  repo_key text,
  plan_agent_id text,
  branch text,
  base_ref text,
  status text,
  gate_commit text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  WITH me AS (
    SELECT current_setting('app.user_id', true) AS u
    WHERE coalesce(current_setting('app.user_id', true), '') <> ''
  )
  SELECT p.repo_key, p.agent_id::text, p.branch, p.base_ref, p.status,
    CASE WHEN g.state = 'passed' AND p.status = 'ready_to_ship' THEN g.commit_sha END
  FROM me
  JOIN runtime.plan p ON p.user_id = me.u
  LEFT JOIN runtime.plan_gate g ON g.plan_id = p.id AND g.user_id = me.u
  WHERE p.status <> 'abandoned'
    AND p.repo_key NOT LIKE 'local:%'
    AND strpos(split_part(p.repo_key, '/', 1), ':') = 0
    AND split_part(p.repo_key, '/', 1) = lower(p_host)
  ORDER BY p.updated_at DESC, p.id DESC
$$;

-- A2. The hosts of the user's plans.
DROP FUNCTION IF EXISTS policy.dev_plan_hosts(text);
CREATE FUNCTION policy.dev_plan_hosts(p_agent_id text)
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  SELECT DISTINCT split_part(p.repo_key, '/', 1)
  FROM (SELECT current_setting('app.user_id', true) AS u) me
  JOIN runtime.plan p ON p.user_id = me.u
  WHERE coalesce(me.u, '') <> ''
    AND p.status <> 'abandoned'
    AND p.repo_key NOT LIKE 'local:%'
$$;

GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.dev_push_plans(text, text) OWNER TO runtime_owner;
ALTER FUNCTION policy.dev_plan_hosts(text) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.dev_push_plans(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION policy.dev_plan_hosts(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.dev_push_plans(text, text) TO policy_owner;
GRANT EXECUTE ON FUNCTION policy.dev_plan_hosts(text) TO policy_owner;

-- B1. A ref without one leading 'refs/heads/', then without one leading 'origin/'.
CREATE OR REPLACE FUNCTION runtime.plan_ref_norm(p_ref text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT regexp_replace(regexp_replace(p_ref, '^refs/heads/', ''), '^origin/', '')
$$;

-- B2. The trigger function. It runs as the writer: runtime_owner inside every plan function.
CREATE OR REPLACE FUNCTION runtime.plan_branch_rules() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_live constant text[] := '{open,paused,needs_user,ready_to_ship}';
  v_insert boolean := TG_OP = 'INSERT';
  v_branch_moved boolean := false;
  v_key_moved boolean := false;
  v_status_moved boolean := false;
  v_into_live boolean := false;
BEGIN
  IF coalesce(NEW.branch, '') = '' THEN RETURN NEW; END IF;
  IF NOT v_insert THEN
    v_branch_moved := OLD.branch IS DISTINCT FROM NEW.branch;
    v_key_moved := OLD.repo_key IS DISTINCT FROM NEW.repo_key;
    v_status_moved := OLD.status IS DISTINCT FROM NEW.status;
    v_into_live := NOT (OLD.status = ANY (v_live)) AND NEW.status = ANY (v_live);
  END IF;
  -- (i) The gate was computed on this branch.
  IF v_branch_moved AND EXISTS (SELECT 1 FROM runtime.plan_gate g
      WHERE g.plan_id = NEW.id AND g.user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'plan_branch_frozen' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.repo_key LIKE 'local:%' THEN RETURN NEW; END IF;
  -- (ii) Work on the base itself.
  IF (v_insert OR v_branch_moved OR v_key_moved OR v_into_live
      OR OLD.base_ref IS DISTINCT FROM NEW.base_ref)
     AND runtime.plan_ref_norm(NEW.branch) = runtime.plan_ref_norm(NEW.base_ref) THEN
    RAISE EXCEPTION 'plan_branch_is_base' USING ERRCODE = 'P0001';
  END IF;
  -- (iii) Another agent's live plan on the same branch.
  IF NEW.status = ANY (v_live) AND (v_insert OR v_branch_moved OR v_key_moved OR v_status_moved)
  THEN
    -- Serialises the writers of one user and key, so two cannot pass this test together. Safe:
    -- the writer already holds this plan row, and no function takes a 'plan_branch:' lock before
    -- a plan row, so no lock cycle can form.
    PERFORM pg_advisory_xact_lock(
      hashtextextended('plan_branch:' || NEW.user_id || ':' || NEW.repo_key, 0));
    IF EXISTS (SELECT 1 FROM runtime.plan p
        WHERE p.user_id = NEW.user_id AND p.repo_key = NEW.repo_key AND p.id <> NEW.id
          AND p.agent_id <> NEW.agent_id AND p.status = ANY (v_live)
          AND runtime.plan_ref_norm(p.branch) = runtime.plan_ref_norm(NEW.branch)) THEN
      RAISE EXCEPTION 'plan_branch_taken' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$;

ALTER FUNCTION runtime.plan_ref_norm(text) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_ref_norm(text) FROM PUBLIC;
ALTER FUNCTION runtime.plan_branch_rules() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_branch_rules() FROM PUBLIC;

DROP TRIGGER IF EXISTS plan_branch_rules ON runtime.plan;
CREATE TRIGGER plan_branch_rules
  BEFORE INSERT OR UPDATE OF branch, base_ref, status, repo_key ON runtime.plan
  FOR EACH ROW EXECUTE FUNCTION runtime.plan_branch_rules();
