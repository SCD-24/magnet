-- Owning component: operational-store (group rooms; additive, idempotent).
-- Event Ingestion validates a message posted to a room before appending it: the room must not be
-- archived and a targetAgentId must be a member. It only reads; tenant_isolation still applies, so
-- it sees nothing outside the caller's tenant context.
GRANT USAGE ON SCHEMA runtime TO event_ingestion_writer;
GRANT SELECT ON runtime.room, runtime.room_member TO event_ingestion_writer;
