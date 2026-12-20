ALTER TABLE policy.policy_decision ADD COLUMN IF NOT EXISTS request_id public.ulid;
ALTER TABLE policy.policy_decision ADD COLUMN IF NOT EXISTS tool_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS policy_decision_one_allow_per_request
  ON policy.policy_decision (request_id) WHERE outcome = 'allow';
CREATE INDEX IF NOT EXISTS policy_decision_request_id_idx
  ON policy.policy_decision (request_id);

ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS request_id public.ulid;
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS consumed_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS approval_one_per_request
  ON policy.approval (request_id) WHERE request_id IS NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_status_check' AND conrelid = 'policy.approval'::regclass
  ) THEN
    ALTER TABLE policy.approval ADD CONSTRAINT approval_status_check
      CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')) NOT VALID;
  END IF;
END
$$;

ALTER TABLE policy.execution_token ADD COLUMN IF NOT EXISTS kid text;
ALTER TABLE policy.execution_token ADD COLUMN IF NOT EXISTS max_uses int NOT NULL DEFAULT 1;

ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS definition_version int;

DROP POLICY IF EXISTS task_principal_lookup ON runtime.task;
CREATE POLICY task_principal_lookup ON runtime.task
  FOR SELECT TO runtime_owner USING (current_user = 'runtime_owner');

CREATE OR REPLACE FUNCTION policy.task_principal(p_task_id public.ulid)
RETURNS TABLE (
  user_id public.ulid,
  owner_agent_id public.ulid,
  mode text,
  definition_version int,
  delegation_depth int
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT t.user_id, t.owner_agent_id, t.mode, t.definition_version, t.delegation_depth
  FROM runtime.task t WHERE t.id = p_task_id
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_principal(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_principal(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_principal(public.ulid) TO policy_owner;

GRANT USAGE ON SCHEMA policy TO registry_owner;
GRANT SELECT ON policy."grant" TO registry_owner;
