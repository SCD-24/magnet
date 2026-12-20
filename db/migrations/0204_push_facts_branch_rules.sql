SET LOCAL lock_timeout = '5s';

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

CREATE OR REPLACE FUNCTION runtime.plan_ref_norm(p_ref text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  SELECT regexp_replace(regexp_replace(p_ref, '^refs/heads/', ''), '^origin/', '')
$$;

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
