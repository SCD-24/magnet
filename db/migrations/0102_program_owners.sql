-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Which agent may have background programs on which VM, recorded before a start_program reaches the
-- daemon so no program runs untracked. The idle loop reads it to keep a VM awake while a program's
-- owner has an unfinished task, and to stop programs the runtime must end itself: stop_pending
-- carries a stop across a VM's sleep (agent deleted, placement changed) until the VM is RUNNING and
-- the daemon confirmed it. Every recorded start draws a new epoch from one sequence that never
-- cycles, so no value repeats, even when a row is forgotten and inserted again, and a finished stop
-- cannot forget a start that raced it. starts_open counts starts recorded and not yet answered,
-- valid until start_until (epoch seconds), which outlasts the call's deadline: while one is open
-- nothing forgets the row, as its program may still appear, and a runtime that crashed mid-start
-- leaves a count that expires. A row may outlive its programs (they exited, crashed or were stopped
-- by the agent); the idle scan asks the daemon before such a row holds a VM awake and drops it when
-- none runs. A cold boot removes the VM's rows, pending stops included, as nothing is left to stop.
CREATE SEQUENCE IF NOT EXISTS computer.vm_program_owner_epoch_seq AS bigint NO CYCLE;
ALTER SEQUENCE computer.vm_program_owner_epoch_seq OWNER TO computer_owner;
CREATE TABLE IF NOT EXISTS computer.vm_program_owner (
  vm_id public.ulid NOT NULL REFERENCES computer.vm (id) ON DELETE CASCADE,
  agent_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  epoch bigint NOT NULL DEFAULT nextval('computer.vm_program_owner_epoch_seq'),
  stop_pending boolean NOT NULL DEFAULT false,
  starts_open int NOT NULL DEFAULT 0,
  start_until bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (vm_id, agent_id)
);
ALTER TABLE computer.vm_program_owner OWNER TO computer_owner;
ALTER TABLE computer.vm_program_owner ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.vm_program_owner FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.vm_program_owner;
CREATE POLICY tenant_isolation ON computer.vm_program_owner
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
-- As idle_scan on computer.vm (0028): only inside the SECURITY DEFINER scan below.
DROP POLICY IF EXISTS idle_scan ON computer.vm_program_owner;
CREATE POLICY idle_scan ON computer.vm_program_owner
  FOR SELECT TO computer_owner USING (current_user = 'computer_owner');
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.vm_program_owner TO computer_service;
GRANT USAGE ON SEQUENCE computer.vm_program_owner_epoch_seq TO computer_service;

CREATE INDEX IF NOT EXISTS vm_program_owner_agent_idx
  ON computer.vm_program_owner (user_id, agent_id);

-- The idle scan: RUNNING VMs with a recorded owner, across tenants, one page after p_after.
CREATE OR REPLACE FUNCTION computer.list_program_vms(p_after text, p_limit int)
RETURNS TABLE (id public.ulid, user_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT DISTINCT v.id, v.user_id FROM computer.vm_program_owner o
  JOIN computer.vm v ON v.id = o.vm_id
  WHERE v.state = 'running' AND v.id > p_after
  ORDER BY v.id
  LIMIT p_limit
$$;
ALTER FUNCTION computer.list_program_vms(text, int) OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.list_program_vms(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.list_program_vms(text, int) TO computer_service;

-- Whether an agent's programs should stop: it was archived or no longer exists. Polled, because
-- nothing tells the runtime about an archive. computer_service gets this one answer and no read of
-- the status, and rows stay filtered by registry.agent's tenant_isolation: an agent of another
-- tenant reads as missing, the same answer as an id that never existed, so the function cannot list
-- agents. Without app.user_id every agent would read as missing, so that is an error, never a stop.
GRANT USAGE ON SCHEMA registry TO computer_owner;
GRANT SELECT (id, status) ON registry.agent TO computer_owner;
CREATE OR REPLACE FUNCTION computer.agent_programs_should_stop(p_agent_id text)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF coalesce(current_setting('app.user_id', true), '') = '' THEN
    RAISE EXCEPTION 'app.user_id is not set' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM registry.agent a
    WHERE a.id = p_agent_id AND a.status IS DISTINCT FROM 'archived'
  );
END
$$;
ALTER FUNCTION computer.agent_programs_should_stop(text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.agent_programs_should_stop(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.agent_programs_should_stop(text) TO computer_service;

-- Whether an agent has an unfinished task, the one fact that keeps its programs' VM awake. Same
-- list as agent-runtime's agent-deleted-subscriber.ts. computer_service gets no read of tasks, and
-- rows stay filtered by runtime.task's tenant_isolation (0090 granted the other columns).
GRANT SELECT (status) ON runtime.task TO computer_owner;
CREATE INDEX IF NOT EXISTS task_owner_unfinished_idx ON runtime.task (owner_agent_id)
  WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control',
    'awaiting_delegations');
CREATE OR REPLACE FUNCTION computer.agent_has_unfinished_task(p_agent_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM runtime.task t
    WHERE t.owner_agent_id = p_agent_id
      AND t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control',
        'awaiting_delegations')
  )
$$;
ALTER FUNCTION computer.agent_has_unfinished_task(text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.agent_has_unfinished_task(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.agent_has_unfinished_task(text) TO computer_service;
