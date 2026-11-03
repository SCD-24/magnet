-- Owning component: policy-engine (room-chain approvals; additive, idempotent).
-- One approval per room conversation: when the user approves a tainted agent message in a room
-- chain and the Policy Guard consumes that approval, the guard records a scope row for the
-- (user, room, chain). While it is live, later tainted agent messages of the same chain to a
-- member of the same room are allowed (reason room_chain_approved) instead of asked again. The
-- guard derives room and chain itself: the chain is runtime.task.correlation_id, the room is
-- the thread of the task's own task.created event (a room IS a thread: room.id = threadId).
CREATE TABLE IF NOT EXISTS policy.room_chain_approval (
  approval_id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  room_id public.ulid NOT NULL,
  chain_id public.ulid NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS room_chain_approval_scope_idx
  ON policy.room_chain_approval (user_id, room_id, chain_id, expires_at DESC);

ALTER TABLE policy.room_chain_approval OWNER TO policy_owner;
ALTER TABLE policy.room_chain_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.room_chain_approval FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy.room_chain_approval;
CREATE POLICY tenant_isolation ON policy.room_chain_approval
  USING (user_id = current_setting('app.user_id', true));

-- The guard (a member of policy_owner) resolves a task's room and chain inside its tenant
-- transaction: read-only column grants; every row stays filtered by the tables' own
-- tenant_isolation policies on app.user_id.
GRANT USAGE ON SCHEMA runtime TO policy_owner;
GRANT USAGE ON SCHEMA event_log TO policy_owner;
GRANT SELECT (id, user_id, correlation_id) ON runtime.task TO policy_owner;
GRANT SELECT (id, user_id) ON runtime.room TO policy_owner;
GRANT SELECT (room_id, user_id, agent_id) ON runtime.room_member TO policy_owner;
GRANT SELECT (task_id, user_id, type, payload, source, trust) ON event_log.event TO policy_owner;

-- Whether the approved action can become a standing rule, decided by the guard when it records
-- the ASK (api/convertible.rs) so every reader shows the same answer. NULL on older approvals.
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS convertible boolean;
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS not_convertible_reason text;
GRANT SELECT (convertible, not_convertible_reason) ON policy.approval TO platform_api_reader;
