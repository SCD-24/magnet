CREATE INDEX IF NOT EXISTS event_agent_type_time_idx
    ON event_log.event (user_id, agent_id, type, occurred_at);
