DROP POLICY IF EXISTS scheduler_insert_types ON event_log.event;
CREATE POLICY scheduler_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO scheduler_service
  WITH CHECK (
    type IN ('trigger.fired', 'task.created', 'routine.run.skipped')
    AND trust = 'system'
    AND source = 'task-scheduler'
  );

CREATE UNIQUE INDEX IF NOT EXISTS trigger_routine_id_key
  ON scheduling."trigger" (routine_id) WHERE routine_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS task_routine_active_idx
  ON runtime.task (routine_id) WHERE routine_id IS NOT NULL AND status IN ('queued', 'running');
