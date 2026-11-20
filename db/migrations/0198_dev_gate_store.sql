-- Owning component: operational-store (schemas runtime and policy; additive, idempotent).
-- Storage for the dev gate and the pull-request approval settings. This migration adds only
-- tables, columns, grants and user-delete triggers; nothing reads or writes them until the
-- functions of migration 0199 and a later Guard release do, and a previous release's pods keep
-- working: they name their columns on insert, and every new column has a default or is nullable.
-- 1. runtime.dev_agent_setting: per agent, whether the dev gate is required and whether a push
--    may use force-with-lease. A missing row is off. Owned by runtime_owner, forced RLS.
-- 2. runtime.plan_gate: the one gate result of a plan, removed with the plan (ON DELETE CASCADE).
--    runtime_service and platform_api_plans read both runtime tables; no role writes them here,
--    the writes are functions of migration 0199.
-- 3. policy.pr_approval_setting: what the user chose for opening and merging a pull request. Owned
--    by policy_owner as policy.user_skip_all (0100) is: the Policy Guard is its only reader and
--    writer. A merge has no 'auto'. NULL means unset.
-- 4. policy.approval gains the pull-request stage columns; platform_api_reader reads them.
-- 5. policy.pr_block_notice: why a pull-request step was held back, per agent. Guard-only writer.
-- 6. User delete. A trigger removes the user's policy rows (as 0100 does), and a second trigger
--    the user's rows in the runtime tables that hold a user_id and do not cascade from
--    registry."user": the plan store (a plan takes its children, verify runs and gate with it),
--    sub-agents (their plan_id has no foreign key, so they are deleted explicitly), repository maps, approved checks, check proposals, repository settings and dev agent
--    settings. There is no purge by agent: agent ids are never reused.
-- Lock order inside the one function that locks anything: plan rows before their children.

-- 1. Dev agent setting and plan gate.
CREATE TABLE IF NOT EXISTS runtime.dev_agent_setting (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  require_gate boolean NOT NULL DEFAULT false,
  force_with_lease boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, agent_id)
);

CREATE TABLE IF NOT EXISTS runtime.plan_gate (
  plan_id public.ulid PRIMARY KEY REFERENCES runtime.plan (id) ON DELETE CASCADE,
  user_id public.ulid NOT NULL,
  commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  remote_base_sha text CHECK (remote_base_sha ~ '^[0-9a-f]{40}$'),
  state text NOT NULL CHECK (state IN ('passed', 'failed', 'needs_ack')),
  clauses jsonb NOT NULL
    CHECK (jsonb_typeof(clauses) = 'array' AND jsonb_array_length(clauses) <= 8),
  check_files jsonb NOT NULL DEFAULT '[]',
  computed_at timestamptz NOT NULL DEFAULT now(),
  acked_commit text CHECK (acked_commit ~ '^[0-9a-f]{40}$'),
  acked_at timestamptz
);

ALTER TABLE runtime.dev_agent_setting OWNER TO runtime_owner;
ALTER TABLE runtime.dev_agent_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_agent_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.dev_agent_setting;
CREATE POLICY tenant_isolation ON runtime.dev_agent_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan_gate OWNER TO runtime_owner;
ALTER TABLE runtime.plan_gate ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan_gate FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan_gate;
CREATE POLICY tenant_isolation ON runtime.plan_gate
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.dev_agent_setting, runtime.plan_gate TO runtime_service;
GRANT SELECT ON runtime.dev_agent_setting, runtime.plan_gate TO platform_api_plans;

-- 2. Pull-request approval setting.
CREATE TABLE IF NOT EXISTS policy.pr_approval_setting (
  user_id public.ulid PRIMARY KEY,
  open_pr text CHECK (open_pr IN ('ask', 'auto')),
  merge_pr text CHECK (merge_pr IN ('ask')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE policy.pr_approval_setting OWNER TO policy_owner;
ALTER TABLE policy.pr_approval_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.pr_approval_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy.pr_approval_setting;
CREATE POLICY tenant_isolation ON policy.pr_approval_setting
  USING (user_id = current_setting('app.user_id', true));

-- 3. Approval columns. Old Guard pods name their columns on insert, so the defaults keep them
--    working. pr_gate_commit is the gate commit, or for a merge the probed head, the approval was
--    given on.
ALTER TABLE policy.approval
  ADD COLUMN IF NOT EXISTS pr_stage text CHECK (pr_stage IN ('open_pr', 'merge_pr')),
  ADD COLUMN IF NOT EXISTS pr_ask_once boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pr_gate_commit text CHECK (pr_gate_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$');
GRANT SELECT (pr_stage, pr_ask_once, pr_gate_commit) ON policy.approval TO platform_api_reader;

-- 4. Block notice.
CREATE TABLE IF NOT EXISTS policy.pr_block_notice (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  role text NOT NULL CHECK (role IN ('open_pr', 'merge_pr')),
  reason text NOT NULL CHECK (char_length(reason) <= 40),
  repo_key text,
  branch text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pr_block_notice_agent_idx
  ON policy.pr_block_notice (user_id, agent_id, at DESC);

ALTER TABLE policy.pr_block_notice OWNER TO policy_owner;
ALTER TABLE policy.pr_block_notice ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.pr_block_notice FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy.pr_block_notice;
CREATE POLICY tenant_isolation ON policy.pr_block_notice
  USING (user_id = current_setting('app.user_id', true));
GRANT SELECT ON policy.pr_block_notice TO platform_api_reader;

-- 5. User delete, policy rows. Forced row-level security filters this owner too, so the function
--    scopes itself to the deleted user and puts the setting back (as 0100).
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
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION policy.purge_user_pr_settings() OWNER TO policy_owner;
REVOKE ALL ON FUNCTION policy.purge_user_pr_settings() FROM PUBLIC;

DROP TRIGGER IF EXISTS purge_pr_settings ON registry."user";
CREATE TRIGGER purge_pr_settings
  AFTER DELETE ON registry."user"
  FOR EACH ROW EXECUTE FUNCTION policy.purge_user_pr_settings();

-- 6. User delete, runtime rows. policy_owner cannot delete these, so a function owned by
--    runtime_owner does. Deleting a plan removes its tasks, attempts, links, checks, reviews,
--    findings, notes, verify runs, results, test timings and gate by cascade.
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
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.purge_user_dev_settings() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_user_dev_settings() FROM PUBLIC;

DROP TRIGGER IF EXISTS purge_dev_settings ON registry."user";
CREATE TRIGGER purge_dev_settings
  AFTER DELETE ON registry."user"
  FOR EACH ROW EXECUTE FUNCTION runtime.purge_user_dev_settings();
