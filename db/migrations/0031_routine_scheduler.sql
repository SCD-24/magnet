-- Owning component: operational-store (routine scheduling; additive, idempotent).
-- The task-scheduler fires routines (scheduling.routine, 0029): one scheduling."trigger" row per
-- enabled routine, and with the 'skip' overlap policy it appends routine.run.skipped.

-- Extend the scheduler's RESTRICTIVE insert policy (0016) with routine.run.skipped.
DROP POLICY IF EXISTS scheduler_insert_types ON event_log.event;
CREATE POLICY scheduler_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO scheduler_service
  WITH CHECK (
    type IN ('trigger.fired', 'task.created', 'routine.run.skipped')
    AND trust = 'system'
    AND source = 'task-scheduler'
  );

-- At most one trigger row per routine (the sync upserts on it); definition triggers have none.
CREATE UNIQUE INDEX IF NOT EXISTS trigger_routine_id_key
  ON scheduling."trigger" (routine_id) WHERE routine_id IS NOT NULL;

-- Overlap check: is a routine's task still queued or running?
CREATE INDEX IF NOT EXISTS task_routine_active_idx
  ON runtime.task (routine_id) WHERE routine_id IS NOT NULL AND status IN ('queued', 'running');
