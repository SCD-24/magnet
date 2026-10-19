-- Owning component: operational-store (task definition version backfill, issue #350; idempotent).
-- Every task is now pinned to its owner agent's definition version when it is created (routed and
-- agent-woken tasks by agent-runtime, fired tasks by task-scheduler), and the Policy Guard blocks
-- every proposal of a task whose version is unset (definition_version_unset). Unfinished tasks
-- created before the pin, including queued scheduler tasks the start sweep may still start, would
-- be blocked for their whole run: pin each to its agent's active definition version. Terminal
-- tasks (completed, failed, cancelled, ...) keep their NULL, and so does a task whose agent has no
-- active version. The UPDATE only touches NULL rows, so re-running it is a no-op.
-- runtime.task and registry.agent have FORCE ROW LEVEL SECURITY, so as in 0050 FORCE is lifted only
-- for this UPDATE (the migrator has no app.user_id and would see no rows) and restored in this same
-- transaction (one transaction per migration file). No RLS policy or grant change.
ALTER TABLE runtime.task NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
UPDATE runtime.task t SET definition_version = a.active_definition_version
  FROM registry.agent a
  WHERE a.id = t.owner_agent_id
    AND t.definition_version IS NULL
    AND a.active_definition_version IS NOT NULL
    AND t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control');
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.task FORCE ROW LEVEL SECURITY;
