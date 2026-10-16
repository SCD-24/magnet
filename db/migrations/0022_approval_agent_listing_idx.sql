-- Owning component: operational-store (additive; idempotent).
-- Supports GET /v1/agents/:id/approvals (PolicyGuard.ListAgentApprovals): per-tenant,
-- per-agent listing filtered by status and keyset-paginated by id (ULID, time-ordered).
CREATE INDEX IF NOT EXISTS approval_by_agent_status_idx
    ON policy.approval (user_id, agent_id, status, id);
