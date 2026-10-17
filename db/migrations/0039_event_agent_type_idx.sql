-- Owning component: operational-store (additive; idempotent).
-- Supports GET /v1/agents/:id/usage (Platform API): per-tenant, per-agent aggregation of
-- step.model_call events over an occurred_at range.
CREATE INDEX IF NOT EXISTS event_agent_type_time_idx
    ON event_log.event (user_id, agent_id, type, occurred_at);
