-- Owning component: operational-store (schemas policy, runtime and scheduling; additive, idempotent).
-- Storage for what happens after a pull request is opened. This migration adds only tables,
-- columns, indexes, grants and the two user-delete purge functions with the deletes for the new
-- tables; a previous release's pods keep working: they name their columns on insert, and every
-- new column is nullable or has a default.
-- 1. policy.observed_push: the pushes the Policy Guard saw, per user, agent, repository and ref.
--    Owned by policy_owner like policy.pr_block_notice (0198): the Guard writes and reads it as
--    policy_owner, so no service role holds a grant on it.
-- 2. runtime.plan gains the last known state of the plan's pull request and its checks.
-- 3. scheduling.routine gains an end time and the plan a routine follows up; one routine per plan.
-- 4. runtime.dev_user_setting: the user's follow-up choice (on or off, and for how many days).
--    Owned by runtime_owner, forced RLS; platform_api_plans reads it, nothing writes it here.
-- 5. User delete: the two purge functions of 0198 also remove the new rows of the deleted user.
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
SET LOCAL lock_timeout = '5s';

-- 1. Observed push.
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

-- 2. Pull request state of a plan. Adding a column with its check is idempotent as a whole.
ALTER TABLE runtime.plan
  ADD COLUMN IF NOT EXISTS pr_state text CHECK (pr_state IN ('open', 'merged', 'closed')),
  ADD COLUMN IF NOT EXISTS ci_state text CHECK (ci_state IN ('pending', 'passed', 'failed', 'none')),
  ADD COLUMN IF NOT EXISTS pr_head_sha text CHECK (pr_head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  ADD COLUMN IF NOT EXISTS pr_summary text CHECK (char_length(pr_summary) <= 2000),
  ADD COLUMN IF NOT EXISTS pr_checked_at timestamptz;

-- 3. Routine end time and plan link. Existing routines keep NULL in both.
ALTER TABLE scheduling.routine
  ADD COLUMN IF NOT EXISTS ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS plan_id public.ulid;
CREATE UNIQUE INDEX IF NOT EXISTS routine_plan_id_key
  ON scheduling.routine (plan_id) WHERE plan_id IS NOT NULL;

-- 4. Dev user setting.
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

-- 5. User delete. Each body is that of 0198 with one more delete.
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
