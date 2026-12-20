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
