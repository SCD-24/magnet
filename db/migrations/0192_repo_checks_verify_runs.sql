-- Owning component: operational-store (schema runtime; additive, idempotent).
-- The store of approved repository checks, check proposals, the no-checks setting, verify runs,
-- their per-check results and test timings. Tenant-isolated tables in schema runtime, owned by
-- runtime_owner, forced RLS on app.user_id. An approved check belongs to a user and a repository
-- key (the plan store's repo_key), never to one agent. The counts (one setup check, fifteen other
-- checks with timeouts summing to at most 6000 s, 32 pending proposals, 2000 test rows per check)
-- are enforced by functions, not here. runtime_service reads the tables; no role writes them
-- here, and agent_worker_plan has no privilege on them.
-- script_bound (generated, on repo_check and repo_check_proposal): false = UNBOUND: the check was
-- approved by its command text only, nothing was hashed (its script text is empty, so script_sha256
-- is the sha256 of the empty string).

-- 1. The approval hash: the one place its formula is written.
CREATE OR REPLACE FUNCTION runtime.repo_check_hash(
  tier text, command text, script_sha256 text, affected_command text, report_path text,
  timeout_s integer
) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.jsonb_build_array(tier, command, script_sha256,
      coalesce(affected_command, ''), coalesce(report_path, ''), timeout_s
    )::text, 'UTF8')), 'hex')
$$;
REVOKE ALL ON FUNCTION runtime.repo_check_hash(text, text, text, text, text, integer) FROM PUBLIC;

-- 2. Tables. A text column cannot hold a NUL byte, so the no-NUL rule of `command` needs no constraint.
CREATE TABLE IF NOT EXISTS runtime.repo_check (
  user_id public.ulid NOT NULL,
  repo_key text NOT NULL,
  id text NOT NULL,
  tier text NOT NULL,
  command text NOT NULL,
  script_text text NOT NULL DEFAULT '',
  script_sha256 text NOT NULL,
  script_bound boolean GENERATED ALWAYS AS (script_sha256 <> pg_catalog.encode(pg_catalog.sha256(''::bytea), 'hex')) STORED,
  approval_hash text NOT NULL,
  paths jsonb NOT NULL DEFAULT '[]',
  affected_command text,
  report_path text,
  timeout_s integer NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  approved_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, repo_key, id),
  CONSTRAINT repo_check_repo_key_len CHECK (char_length(repo_key) BETWEEN 1 AND 600),
  CONSTRAINT repo_check_id_pattern CHECK (id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
  CONSTRAINT repo_check_tier CHECK (tier IN ('setup', 'fast', 'slow')),
  CONSTRAINT repo_check_command_len CHECK (char_length(command) BETWEEN 1 AND 1000),
  CONSTRAINT repo_check_script_text_len CHECK (char_length(script_text) <= 16384),
  CONSTRAINT repo_check_script_sha256 CHECK (script_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT repo_check_approval_hash CHECK (approval_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT repo_check_paths CHECK (jsonb_typeof(paths) = 'array' AND jsonb_array_length(paths) <= 32 AND NOT jsonb_path_exists(paths, '$[*] ? (@.type() != "string" || @.string() like_regex ".{150}.{151}" flag "s")')),
  CONSTRAINT repo_check_affected_command_len CHECK (char_length(affected_command) <= 1000),
  CONSTRAINT repo_check_report_path CHECK (char_length(report_path) <= 300 AND report_path !~ '[\\[:cntrl:]]' AND report_path <> '' AND report_path !~ '^/' AND report_path !~ '(^|/)\.\.(/|$)'),
  CONSTRAINT repo_check_timeout CHECK (timeout_s BETWEEN 1 AND 7200)
);
CREATE UNIQUE INDEX IF NOT EXISTS repo_check_one_setup
  ON runtime.repo_check (user_id, repo_key) WHERE tier = 'setup';

CREATE TABLE IF NOT EXISTS runtime.repo_check_proposal (
  user_id public.ulid NOT NULL,
  repo_key text NOT NULL,
  approval_hash text NOT NULL,
  check_id text NOT NULL,
  tier text NOT NULL,
  command text NOT NULL,
  script_text text NOT NULL DEFAULT '',
  script_sha256 text NOT NULL,
  script_bound boolean GENERATED ALWAYS AS (script_sha256 <> pg_catalog.encode(pg_catalog.sha256(''::bytea), 'hex')) STORED,
  paths jsonb NOT NULL DEFAULT '[]',
  affected_command text,
  report_path text,
  timeout_s integer NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  source text NOT NULL DEFAULT 'proposed',
  -- No plan_id foreign key: a proposal outlives its plan.
  agent_id public.ulid NOT NULL,
  plan_id public.ulid,
  tainted boolean NOT NULL DEFAULT false,
  proposed_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  PRIMARY KEY (user_id, repo_key, approval_hash),
  CONSTRAINT repo_check_proposal_repo_key_len CHECK (char_length(repo_key) BETWEEN 1 AND 600),
  CONSTRAINT repo_check_proposal_approval_hash CHECK (approval_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT repo_check_proposal_check_id CHECK (check_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
  CONSTRAINT repo_check_proposal_tier CHECK (tier IN ('setup', 'fast', 'slow')),
  CONSTRAINT repo_check_proposal_command_len CHECK (char_length(command) BETWEEN 1 AND 1000),
  CONSTRAINT repo_check_proposal_script_text_len CHECK (char_length(script_text) <= 16384),
  CONSTRAINT repo_check_proposal_script_sha256 CHECK (script_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT repo_check_proposal_paths CHECK (jsonb_typeof(paths) = 'array' AND jsonb_array_length(paths) <= 32 AND NOT jsonb_path_exists(paths, '$[*] ? (@.type() != "string" || @.string() like_regex ".{150}.{151}" flag "s")')),
  CONSTRAINT repo_check_proposal_affected_command_len CHECK (char_length(affected_command) <= 1000),
  CONSTRAINT repo_check_proposal_report_path CHECK (char_length(report_path) <= 300 AND report_path !~ '[\\[:cntrl:]]' AND report_path <> '' AND report_path !~ '^/' AND report_path !~ '(^|/)\.\.(/|$)'),
  CONSTRAINT repo_check_proposal_timeout CHECK (timeout_s BETWEEN 1 AND 7200),
  CONSTRAINT repo_check_proposal_state CHECK (state IN ('pending', 'rejected')),
  CONSTRAINT repo_check_proposal_source CHECK (source IN ('proposed', 'changed'))
);

CREATE TABLE IF NOT EXISTS runtime.repo_setting (
  user_id public.ulid NOT NULL,
  repo_key text NOT NULL,
  no_checks boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, repo_key),
  CONSTRAINT repo_setting_repo_key_len CHECK (char_length(repo_key) BETWEEN 1 AND 600)
);

CREATE TABLE IF NOT EXISTS runtime.verify_run (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  plan_id public.ulid NOT NULL REFERENCES runtime.plan (id) ON DELETE CASCADE,
  kind text NOT NULL,
  scope text,
  wave integer,
  repo_path text,
  commit_sha text,
  rerun_id public.ulid,
  state text NOT NULL DEFAULT 'requested',
  error text,
  args jsonb NOT NULL DEFAULT '{}',
  requested_task_id public.ulid,
  task_ids jsonb NOT NULL DEFAULT '[]',
  tainted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  CONSTRAINT verify_run_kind CHECK (kind IN ('verify', 'resolve', 'gate')),
  CONSTRAINT verify_run_scope CHECK (scope IN ('wave', 'plan')),
  CONSTRAINT verify_run_state CHECK (state IN ('requested', 'running', 'passed', 'failed', 'lost')),
  CONSTRAINT verify_run_commit_sha CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  CONSTRAINT verify_run_repo_path CHECK (repo_path ~ '^~/[^/\\[:space:][:cntrl:]:,]+(/[^/\\[:space:][:cntrl:]:,]+)*$' AND repo_path !~ '(^|/)\.{1,2}(/|$)' AND octet_length(repo_path) <= 1024),
  CONSTRAINT verify_run_error_len CHECK (char_length(error) <= 100),
  CONSTRAINT verify_run_task_ids CHECK (jsonb_typeof(task_ids) = 'array')
);
CREATE INDEX IF NOT EXISTS verify_run_plan_created_idx ON runtime.verify_run (plan_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS verify_run_one_live
  ON runtime.verify_run (plan_id) WHERE state IN ('requested', 'running');

CREATE TABLE IF NOT EXISTS runtime.verify_result (
  run_id public.ulid NOT NULL REFERENCES runtime.verify_run (id) ON DELETE CASCADE,
  user_id public.ulid NOT NULL,
  check_id text NOT NULL,
  attempt integer NOT NULL,
  tier text NOT NULL,
  command text NOT NULL,
  exit_code integer,
  duration_ms integer,
  timed_out boolean NOT NULL DEFAULT false,
  ran boolean NOT NULL DEFAULT false,
  flaky boolean NOT NULL DEFAULT false,
  script_changed boolean NOT NULL DEFAULT false,
  output_tail text NOT NULL DEFAULT '',
  tainted boolean NOT NULL DEFAULT true,
  PRIMARY KEY (run_id, check_id, attempt),
  CONSTRAINT verify_result_check_id CHECK (check_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
  CONSTRAINT verify_result_attempt CHECK (attempt IN (1, 2)),
  CONSTRAINT verify_result_tier CHECK (tier IN ('setup', 'fast', 'slow')),
  CONSTRAINT verify_result_command_len CHECK (char_length(command) BETWEEN 1 AND 1000),
  CONSTRAINT verify_result_output_tail_len CHECK (char_length(output_tail) <= 65536)
);

CREATE TABLE IF NOT EXISTS runtime.verify_test (
  run_id public.ulid NOT NULL REFERENCES runtime.verify_run (id) ON DELETE CASCADE,
  user_id public.ulid NOT NULL,
  check_id text NOT NULL,
  seq integer NOT NULL,
  name text NOT NULL,
  duration_ms integer,
  outcome text NOT NULL,
  PRIMARY KEY (run_id, check_id, seq),
  CONSTRAINT verify_test_check_id CHECK (check_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
  CONSTRAINT verify_test_name_len CHECK (char_length(name) BETWEEN 1 AND 300),
  CONSTRAINT verify_test_outcome CHECK (outcome IN ('passed', 'failed', 'skipped'))
);

COMMENT ON COLUMN runtime.repo_check.script_bound IS
  'script_bound false = UNBOUND: the check was approved by its command text only, nothing was hashed';
COMMENT ON COLUMN runtime.repo_check_proposal.script_bound IS
  'script_bound false = UNBOUND: the check was approved by its command text only, nothing was hashed';

-- 3. Ownership and row-level security.
ALTER TABLE runtime.repo_check OWNER TO runtime_owner;
ALTER TABLE runtime.repo_check ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.repo_check FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.repo_check;
CREATE POLICY tenant_isolation ON runtime.repo_check
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.repo_check_proposal OWNER TO runtime_owner;
ALTER TABLE runtime.repo_check_proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.repo_check_proposal FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.repo_check_proposal;
CREATE POLICY tenant_isolation ON runtime.repo_check_proposal
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.repo_setting OWNER TO runtime_owner;
ALTER TABLE runtime.repo_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.repo_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.repo_setting;
CREATE POLICY tenant_isolation ON runtime.repo_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.verify_run OWNER TO runtime_owner;
ALTER TABLE runtime.verify_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.verify_run FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.verify_run;
CREATE POLICY tenant_isolation ON runtime.verify_run
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.verify_result OWNER TO runtime_owner;
ALTER TABLE runtime.verify_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.verify_result FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.verify_result;
CREATE POLICY tenant_isolation ON runtime.verify_result
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.verify_test OWNER TO runtime_owner;
ALTER TABLE runtime.verify_test ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.verify_test FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.verify_test;
CREATE POLICY tenant_isolation ON runtime.verify_test
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

-- 4. Grants.
GRANT SELECT ON runtime.repo_check, runtime.repo_check_proposal, runtime.repo_setting,
  runtime.verify_run, runtime.verify_result, runtime.verify_test TO runtime_service;
