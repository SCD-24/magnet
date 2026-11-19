-- Owning component: operational-store (a sub-agent's working folder; additive, idempotent).
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
-- 1. runtime.sub_agent gains workspace_repo (the `repo` spawn input), workspace_kind ('worktree'
--    or 'folder'), workspace_branch, workspace_base_sha (the commit the branch started at),
--    workspace_head_sha and workspace_state. Every column is nullable with no default, so the
--    ALTER rewrites nothing and rows written before it read as null. NULL workspace_state means
--    the sub-agent has no folder of its own; a non-null one needs isolation = 'workspace'.
--    runtime_service's write grant and platform_api_reader's read grant are table-level (0147).
-- 2. policy.task_sub_agent also returns isolation and workspace_path, appended after review_id.
SET LOCAL lock_timeout = '5s';

ALTER TABLE runtime.sub_agent
  ADD COLUMN IF NOT EXISTS workspace_repo text,
  ADD COLUMN IF NOT EXISTS workspace_kind text,
  ADD COLUMN IF NOT EXISTS workspace_branch text,
  ADD COLUMN IF NOT EXISTS workspace_base_sha text,
  ADD COLUMN IF NOT EXISTS workspace_head_sha text,
  ADD COLUMN IF NOT EXISTS workspace_state text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.sub_agent'::regclass
      AND conname = 'sub_agent_workspace_repo'
  ) THEN
    ALTER TABLE runtime.sub_agent
      ADD CONSTRAINT sub_agent_workspace_repo
      CHECK (workspace_repo IS NULL OR (
        char_length(workspace_repo) BETWEEN 3 AND 1024 AND left(workspace_repo, 2) = '~/'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.sub_agent'::regclass
      AND conname = 'sub_agent_workspace_kind'
  ) THEN
    ALTER TABLE runtime.sub_agent
      ADD CONSTRAINT sub_agent_workspace_kind
      CHECK (workspace_kind IS NULL OR workspace_kind IN ('worktree', 'folder'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.sub_agent'::regclass
      AND conname = 'sub_agent_workspace_branch'
  ) THEN
    ALTER TABLE runtime.sub_agent
      ADD CONSTRAINT sub_agent_workspace_branch
      CHECK (workspace_branch IS NULL OR char_length(workspace_branch) BETWEEN 1 AND 200);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.sub_agent'::regclass
      AND conname = 'sub_agent_workspace_shas'
  ) THEN
    ALTER TABLE runtime.sub_agent
      ADD CONSTRAINT sub_agent_workspace_shas
      CHECK (
        (workspace_base_sha IS NULL OR workspace_base_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')
        AND (workspace_head_sha IS NULL OR workspace_head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.sub_agent'::regclass
      AND conname = 'sub_agent_workspace_state'
  ) THEN
    ALTER TABLE runtime.sub_agent
      ADD CONSTRAINT sub_agent_workspace_state
      CHECK (workspace_state IS NULL OR workspace_state IN
        ('pending', 'ready', 'removed', 'kept', 'failed', 'merged', 'conflict', 'uncommitted'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.sub_agent'::regclass
      AND conname = 'sub_agent_workspace_isolated'
  ) THEN
    ALTER TABLE runtime.sub_agent
      ADD CONSTRAINT sub_agent_workspace_isolated
      CHECK (workspace_state IS NULL OR isolation = 'workspace');
  END IF;
END
$$;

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
  review_id public.ulid,
  isolation text,
  workspace_path text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT s.id, s.agent_id, s.depth, s.root_task_id, s.tools_ceiling, s.skills,
    s.plan_id, s.plan_task_id, s.review_id, s.isolation, s.workspace_path
  FROM runtime.sub_agent s
  WHERE s.child_task_id = p_task_id
    AND s.user_id = current_setting('app.user_id', true)
$$;

GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_sub_agent(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_sub_agent(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_sub_agent(public.ulid) TO policy_owner;
