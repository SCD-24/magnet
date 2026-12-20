GRANT USAGE ON SCHEMA runtime TO computer_owner;
GRANT SELECT (id, user_id, archived_at) ON runtime.room TO computer_owner;
GRANT SELECT (room_id, user_id, agent_id) ON runtime.room_member TO computer_owner;

CREATE OR REPLACE FUNCTION computer.agent_in_room(p_user_id text, p_agent_id text, p_room_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM runtime.room r
    JOIN runtime.room_member m ON m.room_id = r.id AND m.user_id = r.user_id
    WHERE r.id = p_room_id
      AND r.user_id = p_user_id
      AND r.archived_at IS NULL
      AND m.agent_id = p_agent_id
  )
$$;
ALTER FUNCTION computer.agent_in_room(text, text, text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.agent_in_room(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.agent_in_room(text, text, text) TO computer_service;

CREATE TABLE IF NOT EXISTS computer.scratch_clear_pending (
  user_id public.ulid NOT NULL,
  vm_id public.ulid NOT NULL REFERENCES computer.vm (id) ON DELETE CASCADE,
  agent_id public.ulid NOT NULL,
  task_id public.ulid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, task_id)
);
ALTER TABLE computer.scratch_clear_pending OWNER TO computer_owner;
ALTER TABLE computer.scratch_clear_pending ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.scratch_clear_pending FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.scratch_clear_pending;
CREATE POLICY tenant_isolation ON computer.scratch_clear_pending
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.scratch_clear_pending TO computer_service;

CREATE INDEX IF NOT EXISTS scratch_clear_pending_vm_idx
  ON computer.scratch_clear_pending (vm_id);
