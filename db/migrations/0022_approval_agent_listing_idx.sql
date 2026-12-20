CREATE INDEX IF NOT EXISTS approval_by_agent_status_idx
    ON policy.approval (user_id, agent_id, status, id);
