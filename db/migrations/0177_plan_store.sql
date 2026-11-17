-- Owning component: operational-store (the plan store, sub-agent plan columns and the purge of a
-- deleted agent's plans; additive, idempotent).
-- 1. Role agent_worker_plan, as 0088 does for agent_worker_rooms. It gets no table privilege, now
--    or later: it only executes the functions of 0179, 0180 and 0181.
-- 2. Nine tenant-isolated tables in schema runtime: a plan (one open plan per user, agent and
--    repository), its tasks, task attempts, links to runtime tasks, checks, reviews, review
--    findings and notes, plus the repository map, which outlives a plan. Every child row carries
--    user_id and goes with its plan (ON DELETE CASCADE). Every `tainted` column is
--    boolean NOT NULL DEFAULT false; plan_review and plan_finding are written from set B-3 on.
-- 3. runtime_service reads plan and plan_task; no other table grant.
-- 4. runtime.sub_agent gains plan_id, plan_task_id and review_id (nullable, no foreign key), and
--    policy.task_sub_agent returns them.
-- 5. runtime.purge_agent_plans removes a deleted agent's plans and repository maps.

-- 1. Role.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_plan') THEN
    CREATE ROLE agent_worker_plan NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'agent_worker_plan', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT agent_worker_plan TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA runtime TO agent_worker_plan;

-- The dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker') THEN
    GRANT agent_worker_plan TO magnet_agent_worker;
  END IF;
END
$$;

-- 2. Tables.
CREATE TABLE IF NOT EXISTS runtime.plan (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  repo_key text NOT NULL CHECK (char_length(repo_key) BETWEEN 1 AND 600),
  repo_label text NOT NULL CHECK (char_length(repo_label) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'open' CHECK (status IN
    ('open', 'paused', 'needs_user', 'ready_to_ship', 'shipped', 'abandoned')),
  status_reason text CHECK (char_length(status_reason) <= 4000),
  question text CHECK (char_length(question) <= 4000),
  request text NOT NULL CHECK (char_length(request) BETWEEN 1 AND 4000),
  goal text NOT NULL CHECK (char_length(goal) BETWEEN 1 AND 4000),
  out_of_scope text NOT NULL DEFAULT '' CHECK (char_length(out_of_scope) <= 4000),
  assumptions text NOT NULL DEFAULT '' CHECK (char_length(assumptions) <= 4000),
  impact text NOT NULL DEFAULT '' CHECK (char_length(impact) <= 4000),
  base_ref text CHECK (char_length(base_ref) <= 200),
  base_sha text CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  branch text CHECK (char_length(branch) <= 200),
  pr_number integer CHECK (pr_number > 0),
  -- The Plan view (set B-3) renders it as a link, so no other scheme is ever stored, and no
  -- credentials: the host part holds no '@'.
  pr_url text CHECK (char_length(pr_url) <= 500)
    CHECK (pr_url ~ '^https://[^[:space:]"<>@/]+(/[^[:space:]"<>]*)?$'),
  pushed_sha text CHECK (pushed_sha ~ '^[0-9a-f]{40}$'),
  ship_mode text CHECK (ship_mode IN ('pr', 'push-only', 'local')),
  risk jsonb NOT NULL DEFAULT '{}',
  approval_required boolean NOT NULL DEFAULT false,
  approved_at timestamptz,
  tainted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS plan_one_open ON runtime.plan (user_id, agent_id, repo_key)
  WHERE status NOT IN ('shipped', 'abandoned');
CREATE INDEX IF NOT EXISTS plan_agent_updated_idx
  ON runtime.plan (user_id, agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS runtime.plan_task (
  plan_id public.ulid NOT NULL REFERENCES runtime.plan (id) ON DELETE CASCADE,
  id text NOT NULL CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  user_id public.ulid NOT NULL,
  wave integer NOT NULL CHECK (wave BETWEEN 1 AND 8),
  position integer NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  brief text NOT NULL CHECK (char_length(brief) BETWEEN 1 AND 8000),
  files jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(files) = 'array' AND jsonb_array_length(files) <= 100),
  shared_files jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(shared_files) = 'array' AND jsonb_array_length(shared_files) <= 100),
  complexity text CHECK (complexity IN ('low', 'medium', 'high')),
  done_when text NOT NULL CHECK (char_length(done_when) BETWEEN 1 AND 4000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'started', 'blocked', 'done')),
  block_reason text CHECK (char_length(block_reason) <= 4000),
  branch text CHECK (char_length(branch) <= 200),
  tainted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plan_id, id)
);

-- tainted is set from actor.tainted whenever detail holds model text; any view that ever returns
-- detail ORs it in.
CREATE TABLE IF NOT EXISTS runtime.plan_attempt (
  plan_id public.ulid NOT NULL REFERENCES runtime.plan (id) ON DELETE CASCADE,
  task_id text NOT NULL,
  n integer NOT NULL CHECK (n >= 1),
  user_id public.ulid NOT NULL,
  cause text NOT NULL CHECK (cause IN ('verify_failed', 'blocked', 'other')),
  detail text CHECK (char_length(detail) <= 4000),
  tainted boolean NOT NULL DEFAULT false,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plan_id, task_id, n),
  FOREIGN KEY (plan_id, task_id) REFERENCES runtime.plan_task (plan_id, id) ON DELETE CASCADE
);

-- task_id is a runtime.task id with no foreign key: tasks are purged on their own.
CREATE TABLE IF NOT EXISTS runtime.plan_link (
  plan_id public.ulid NOT NULL REFERENCES runtime.plan (id) ON DELETE CASCADE,
  task_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  role text NOT NULL CHECK (role IN ('lead', 'sub', 'reviewer', 'continuation')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plan_id, task_id)
);
CREATE INDEX IF NOT EXISTS plan_link_task_idx ON runtime.plan_link (task_id);

CREATE TABLE IF NOT EXISTS runtime.plan_check (
  id public.ulid PRIMARY KEY,
  plan_id public.ulid NOT NULL REFERENCES runtime.plan (id) ON DELETE CASCADE,
  user_id public.ulid NOT NULL,
  scope text NOT NULL CHECK (scope IN ('wave', 'plan')),
  wave integer,
  commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  command text NOT NULL CHECK (char_length(command) BETWEEN 1 AND 1000),
  exit_code integer NOT NULL,
  summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 4000),
  source text NOT NULL CHECK (source IN ('self', 'runtime')),
  tainted boolean NOT NULL DEFAULT false,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plan_check_plan_at_idx ON runtime.plan_check (plan_id, at);

CREATE TABLE IF NOT EXISTS runtime.plan_review (
  id public.ulid PRIMARY KEY,
  plan_id public.ulid NOT NULL REFERENCES runtime.plan (id) ON DELETE CASCADE,
  user_id public.ulid NOT NULL,
  commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  context text NOT NULL DEFAULT '' CHECK (char_length(context) <= 2000),
  sub_agent_id public.ulid,
  verdict text CHECK (verdict IN ('pass', 'changes_requested')),
  summary text CHECK (char_length(summary) <= 4000),
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'running', 'recorded', 'failed')),
  tainted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  recorded_at timestamptz,
  CHECK (commit_sha <> base_sha),
  UNIQUE (plan_id, id)
);

CREATE TABLE IF NOT EXISTS runtime.plan_finding (
  id public.ulid PRIMARY KEY,
  plan_id public.ulid NOT NULL REFERENCES runtime.plan (id) ON DELETE CASCADE,
  user_id public.ulid NOT NULL,
  review_id public.ulid NOT NULL,
  severity text NOT NULL CHECK (severity IN ('blocking', 'major', 'minor')),
  file text CHECK (char_length(file) <= 300),
  line integer CHECK (line > 0),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 4000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'fix_task')),
  resolution_reason text CHECK (char_length(resolution_reason) <= 4000),
  fix_task_id text,
  ack_required boolean NOT NULL DEFAULT false,
  acked_at timestamptz,
  tainted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (plan_id, review_id) REFERENCES runtime.plan_review (plan_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS plan_finding_plan_status_idx ON runtime.plan_finding (plan_id, status);

-- task_id is the writing task.
CREATE TABLE IF NOT EXISTS runtime.plan_note (
  id public.ulid PRIMARY KEY,
  plan_id public.ulid NOT NULL REFERENCES runtime.plan (id) ON DELETE CASCADE,
  user_id public.ulid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('note', 'decision')),
  decision_kind text
    CHECK (decision_kind IN ('scope', 'design', 'dependency', 'test', 'risk', 'other')),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 4000),
  task_id public.ulid,
  tainted boolean NOT NULL DEFAULT false,
  at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'decision') = (decision_kind IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS plan_note_plan_at_idx ON runtime.plan_note (plan_id, at);

-- No plan_id: a repository map outlives a plan.
CREATE TABLE IF NOT EXISTS runtime.repo_map (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  repo_key text NOT NULL CHECK (char_length(repo_key) BETWEEN 1 AND 600),
  map text NOT NULL CHECK (char_length(map) <= 65536),
  tainted boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, agent_id, repo_key)
);

ALTER TABLE runtime.plan OWNER TO runtime_owner;
ALTER TABLE runtime.plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan;
CREATE POLICY tenant_isolation ON runtime.plan
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan_task OWNER TO runtime_owner;
ALTER TABLE runtime.plan_task ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan_task FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan_task;
CREATE POLICY tenant_isolation ON runtime.plan_task
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan_attempt OWNER TO runtime_owner;
ALTER TABLE runtime.plan_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan_attempt FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan_attempt;
CREATE POLICY tenant_isolation ON runtime.plan_attempt
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan_link OWNER TO runtime_owner;
ALTER TABLE runtime.plan_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan_link FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan_link;
CREATE POLICY tenant_isolation ON runtime.plan_link
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan_check OWNER TO runtime_owner;
ALTER TABLE runtime.plan_check ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan_check FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan_check;
CREATE POLICY tenant_isolation ON runtime.plan_check
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan_review OWNER TO runtime_owner;
ALTER TABLE runtime.plan_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan_review FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan_review;
CREATE POLICY tenant_isolation ON runtime.plan_review
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan_finding OWNER TO runtime_owner;
ALTER TABLE runtime.plan_finding ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan_finding FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan_finding;
CREATE POLICY tenant_isolation ON runtime.plan_finding
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.plan_note OWNER TO runtime_owner;
ALTER TABLE runtime.plan_note ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.plan_note FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.plan_note;
CREATE POLICY tenant_isolation ON runtime.plan_note
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.repo_map OWNER TO runtime_owner;
ALTER TABLE runtime.repo_map ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.repo_map FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.repo_map;
CREATE POLICY tenant_isolation ON runtime.repo_map
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

-- 3. Grants.
GRANT SELECT ON runtime.plan, runtime.plan_task TO runtime_service;

-- 4. Sub-agent plan columns.
ALTER TABLE runtime.sub_agent
  ADD COLUMN IF NOT EXISTS plan_id public.ulid,
  ADD COLUMN IF NOT EXISTS plan_task_id text,
  ADD COLUMN IF NOT EXISTS review_id public.ulid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.sub_agent'::regclass
      AND conname = 'sub_agent_plan_link'
  ) THEN
    ALTER TABLE runtime.sub_agent
      ADD CONSTRAINT sub_agent_plan_link
      CHECK ((plan_task_id IS NULL AND review_id IS NULL) OR plan_id IS NOT NULL);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS sub_agent_plan_task_idx ON runtime.sub_agent (plan_id, plan_task_id)
  WHERE plan_id IS NOT NULL;

DROP FUNCTION IF EXISTS policy.task_sub_agent(public.ulid);
CREATE FUNCTION policy.task_sub_agent(p_task_id public.ulid)
RETURNS TABLE (
  sub_agent_id public.ulid,
  agent_id public.ulid,
  depth int,
  root_task_id public.ulid,
  tools_ceiling jsonb,
  skills jsonb,
  plan_id public.ulid,
  plan_task_id text,
  review_id public.ulid
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT s.id, s.agent_id, s.depth, s.root_task_id, s.tools_ceiling, s.skills,
    s.plan_id, s.plan_task_id, s.review_id
  FROM runtime.sub_agent s
  WHERE s.child_task_id = p_task_id
    AND s.user_id = current_setting('app.user_id', true)
$$;

GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_sub_agent(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_sub_agent(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_sub_agent(public.ulid) TO policy_owner;

-- 5. runtime.purge_agent_plans(agent) -> the number of plans removed in the current tenant. The
-- cascade removes each plan's children; the agent's repository maps go too. It does not check
-- that the agent still exists, so a second run returns 0.
CREATE OR REPLACE FUNCTION runtime.purge_agent_plans(p_agent_id public.ulid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_plans integer;
BEGIN
  IF coalesce(v_user, '') = '' THEN RETURN 0; END IF;
  DELETE FROM runtime.plan WHERE agent_id = p_agent_id AND user_id = v_user;
  GET DIAGNOSTICS v_plans = ROW_COUNT;
  DELETE FROM runtime.repo_map WHERE agent_id = p_agent_id AND user_id = v_user;
  RETURN v_plans;
END
$$;
ALTER FUNCTION runtime.purge_agent_plans(public.ulid) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_agent_plans(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.purge_agent_plans(public.ulid) TO runtime_service;
