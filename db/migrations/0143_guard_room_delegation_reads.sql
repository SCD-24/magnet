-- Owning component: policy-engine (room delegation reads; additive, idempotent).
-- In a room the current lead may delegate to any other current member, and a task delegated out
-- of a room may not delegate again. The guard (a member of policy_owner) resolves both inside its
-- tenant transaction: the room's current lead, and the parent of the delegating task. Read-only
-- column grants; every row stays filtered by the tables' own tenant_isolation policies.
GRANT SELECT (lead_agent_id) ON runtime.room TO policy_owner;
GRANT SELECT (parent_task_id) ON runtime.task TO policy_owner;
