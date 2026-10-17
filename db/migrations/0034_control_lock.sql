-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Who drives an agent's desktop: the agent, or the user who took over. One row per (user, agent);
-- no row means the agent holds the lock at version 0. Every change bumps `version`, which callers
-- pass back as expected_version (optimistic concurrency), and appends one computer.control_changed
-- event. State machine (see services/computer-runtime/src/control.rs):
--   agent -> user (take_over) | requested (agent asks the user for control)
--   requested -> user (take_over) | agent (deny, timeout)
--   user -> agent (hand_back, idle timeout) | handoff_pending (last viewer left; 60 s grace)
--   handoff_pending -> user (viewer is back) | agent (hand_back, grace elapsed)
CREATE TABLE IF NOT EXISTS computer.control_lock (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  state text NOT NULL DEFAULT 'agent'
    CHECK (state IN ('agent', 'handoff_pending', 'user', 'requested')),
  -- The principal that holds the input: the user while state = 'user', else the agent.
  holder public.ulid NOT NULL,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- Whether the idle warning for the current user hold was already emitted.
  warned boolean NOT NULL DEFAULT false,
  -- When the current state lapses back to the agent (idle / viewer-gone / handoff grace); NULL
  -- while the agent holds the lock with nothing pending.
  expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, agent_id),
  CONSTRAINT control_lock_holder CHECK (
    (state IN ('user', 'handoff_pending') AND holder = user_id)
    OR (state IN ('agent', 'requested') AND holder = agent_id))
);
-- The expiry sweep scans locks that are not at rest.
CREATE INDEX IF NOT EXISTS control_lock_expiry_idx
  ON computer.control_lock (expires_at) WHERE expires_at IS NOT NULL;

ALTER TABLE computer.control_lock OWNER TO computer_owner;
ALTER TABLE computer.control_lock ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.control_lock FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.control_lock;
CREATE POLICY tenant_isolation ON computer.control_lock
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
  );

-- The sweep must find due locks across tenants before any app.user_id is known; as in 0028 this
-- is a SECURITY DEFINER function owned by computer_owner (it bypasses FORCE RLS via the policy
-- below, which admits only that role). A lock is due when it lapsed, or when a user hold is within
-- p_warn_ahead seconds of lapsing and has not been warned yet.
DROP POLICY IF EXISTS due_scan ON computer.control_lock;
CREATE POLICY due_scan ON computer.control_lock
  FOR SELECT TO computer_owner USING (current_user = 'computer_owner');

CREATE OR REPLACE FUNCTION computer.list_due_locks(p_now timestamptz, p_warn_ahead int, p_limit int)
RETURNS TABLE (user_id public.ulid, agent_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT l.user_id, l.agent_id FROM computer.control_lock l
  WHERE l.expires_at IS NOT NULL
    AND (l.expires_at <= p_now
         OR (l.state = 'user' AND NOT l.warned
             AND l.expires_at <= p_now + make_interval(secs => p_warn_ahead)))
  ORDER BY l.expires_at
  LIMIT p_limit
$$;
ALTER FUNCTION computer.list_due_locks(timestamptz, int, int) OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.list_due_locks(timestamptz, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.list_due_locks(timestamptz, int, int) TO computer_service;

GRANT SELECT, INSERT, UPDATE ON computer.control_lock TO computer_service;

-- Policy Guard reads the lock (tenant_isolation still applies) to deny computer actions while
-- the user drives.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA computer TO policy_owner;
    GRANT SELECT ON computer.control_lock TO policy_owner;
  END IF;
END
$$;

-- computer_service may now also append computer.control_changed events (system, from
-- computer-runtime). Restrictive policies are ANDed, so this replaces 0028's single policy with
-- one that keeps its two shapes and adds the third.
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
