-- Owning component: operational-store (approvals full loop; additive).
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS decided_at timestamptz;

-- Platform API lists a user's approvals: column-level read only (tenant_isolation
-- still applies; no write grants, no access to other policy tables).
GRANT USAGE ON SCHEMA policy TO platform_api_reader;
GRANT SELECT (id, task_id, agent_id, action, status, expires_at, user_id, action_hash,
              risk_class, request_id, decided_at, decided_by)
  ON policy.approval TO platform_api_reader;

CREATE INDEX IF NOT EXISTS approval_pending_by_user_idx
  ON policy.approval (user_id, status) WHERE status = 'pending';
