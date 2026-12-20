CREATE TABLE IF NOT EXISTS computer.control_lock (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  state text NOT NULL DEFAULT 'agent'
    CHECK (state IN ('agent', 'handoff_pending', 'user', 'requested')),
  holder public.ulid NOT NULL,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  warned boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, agent_id),
  CONSTRAINT control_lock_holder CHECK (
    (state IN ('user', 'handoff_pending') AND holder = user_id)
    OR (state IN ('agent', 'requested') AND holder = agent_id))
);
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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA computer TO policy_owner;
    GRANT SELECT ON computer.control_lock TO policy_owner;
  END IF;
END
$$;

DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
