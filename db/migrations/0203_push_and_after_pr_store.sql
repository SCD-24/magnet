SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS policy.observed_push (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  repo_key text NOT NULL CHECK (char_length(repo_key) BETWEEN 1 AND 600),
  ref text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 300),
  old_sha text NOT NULL CHECK (old_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  new_sha text NOT NULL CHECK (new_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS observed_push_ref_idx
  ON policy.observed_push (user_id, repo_key, ref, at DESC);

ALTER TABLE policy.observed_push OWNER TO policy_owner;
ALTER TABLE policy.observed_push ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.observed_push FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy.observed_push;
CREATE POLICY tenant_isolation ON policy.observed_push
  USING (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan
  ADD COLUMN IF NOT EXISTS pr_state text CHECK (pr_state IN ('open', 'merged', 'closed')),
  ADD COLUMN IF NOT EXISTS ci_state text CHECK (ci_state IN ('pending', 'passed', 'failed', 'none')),
  ADD COLUMN IF NOT EXISTS pr_head_sha text CHECK (pr_head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  ADD COLUMN IF NOT EXISTS pr_summary text CHECK (char_length(pr_summary) <= 2000),
  ADD COLUMN IF NOT EXISTS pr_checked_at timestamptz;

ALTER TABLE scheduling.routine
  ADD COLUMN IF NOT EXISTS ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS plan_id public.ulid;
CREATE UNIQUE INDEX IF NOT EXISTS routine_plan_id_key
  ON scheduling.routine (plan_id) WHERE plan_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS runtime.dev_user_setting (
  user_id public.ulid PRIMARY KEY,
  follow_up boolean NOT NULL DEFAULT true,
  follow_up_days integer NOT NULL DEFAULT 7 CHECK (follow_up_days BETWEEN 1 AND 30),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.dev_user_setting OWNER TO runtime_owner;
ALTER TABLE runtime.dev_user_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_user_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.dev_user_setting;
CREATE POLICY tenant_isolation ON runtime.dev_user_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.dev_user_setting TO platform_api_plans;

CREATE OR REPLACE FUNCTION policy.purge_user_pr_settings()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, policy, public
AS $$
DECLARE
  v_previous text := current_setting('app.user_id', true);
BEGIN
  PERFORM set_config('app.user_id', OLD.id::text, true);
  DELETE FROM policy.pr_approval_setting WHERE user_id = OLD.id;
  DELETE FROM policy.pr_block_notice WHERE user_id = OLD.id;
  DELETE FROM policy.observed_push WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION policy.purge_user_pr_settings() OWNER TO policy_owner;
REVOKE ALL ON FUNCTION policy.purge_user_pr_settings() FROM PUBLIC;

CREATE OR REPLACE FUNCTION runtime.purge_user_dev_settings()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public
AS $$
DECLARE
  v_previous text := current_setting('app.user_id', true);
BEGIN
  PERFORM set_config('app.user_id', OLD.id::text, true);
  DELETE FROM runtime.plan WHERE user_id = OLD.id;
  DELETE FROM runtime.sub_agent WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_map WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check_proposal WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_agent_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_user_setting WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.purge_user_dev_settings() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_user_dev_settings() FROM PUBLIC;
