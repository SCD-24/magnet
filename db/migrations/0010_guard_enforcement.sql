-- Owning component: operational-store (guard enforcement path; additive).
ALTER TABLE policy.policy_decision ADD COLUMN IF NOT EXISTS request_id public.ulid;
ALTER TABLE policy.policy_decision ADD COLUMN IF NOT EXISTS tool_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS policy_decision_one_allow_per_request
  ON policy.policy_decision (request_id) WHERE outcome = 'allow';
CREATE INDEX IF NOT EXISTS policy_decision_request_id_idx
  ON policy.policy_decision (request_id);

ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS request_id public.ulid;
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS consumed_at timestamptz;
-- At most one approval per request: backstop for the guard's per-request advisory lock.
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

-- runtime.task is FORCE RLS, so even its owner is filtered by tenant_isolation.
-- task_principal (SECURITY DEFINER, owned by runtime_owner) must resolve a task
-- before app.user_id is known, so this policy lets runtime_owner SELECT only.
-- Policies apply to MEMBERS of runtime_owner too, and the `magnet` role
-- inherits it, so the policy also requires current_user = 'runtime_owner':
-- that holds only inside SECURITY DEFINER functions owned by runtime_owner
-- (or an explicit SET ROLE), never in an ordinary tenant session, where
-- tenant_isolation still filters reads. Writes remain governed by
-- tenant_isolation. No narrower option: 0001 defines no BYPASSRLS role.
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
-- ALTER ... OWNER requires the new owner to hold CREATE on the function's
-- schema. Grant it only for the ownership change, then revoke, so
-- runtime_owner cannot create other objects in the policy schema.
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_principal(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_principal(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_principal(public.ulid) TO policy_owner;

-- Agent Registry (role registry_owner) serves ListGrants from policy."grant"
-- (owned by policy_owner, FORCE RLS, tenant_isolation). It needs schema USAGE
-- and SELECT; rows stay filtered to the caller's app.user_id by RLS.
GRANT USAGE ON SCHEMA policy TO registry_owner;
GRANT SELECT ON policy."grant" TO registry_owner;
