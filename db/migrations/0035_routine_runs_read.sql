-- Owning component: operational-store (routine run history; additive, idempotent).
-- GET /v1/routines/:id/runs reads a routine's tasks (runtime.task) and their lifecycle events
-- (event_log.event: task.created, task.completed, task.failed, routine.run.skipped) through the
-- same pool that manages routines. The tenant_isolation policies still scope every read to the
-- caller; this only lets platform_api_routines select where platform_api_reader already can.
GRANT USAGE ON SCHEMA runtime, event_log TO platform_api_routines;
GRANT SELECT ON runtime.task, event_log.event TO platform_api_routines;
