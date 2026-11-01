-- Owning component: operational-store (agent delegation; additive, idempotent).
-- kind tells a delegation or its result apart from an ordinary agent message. Existing rows are
-- messages. Runtime writes kind through its table-level INSERT grant on runtime.agent_message (0020).
ALTER TABLE runtime.agent_message ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'message';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.agent_message'::regclass AND conname = 'agent_message_kind_check'
  ) THEN
    ALTER TABLE runtime.agent_message ADD CONSTRAINT agent_message_kind_check
      CHECK (kind IN ('message', 'delegation', 'delegation_result'));
  END IF;
END
$$;

GRANT SELECT (kind) ON runtime.agent_message TO platform_api_reader;

-- Finds the child tasks of a delegating parent task.
CREATE INDEX IF NOT EXISTS task_parent_task_idx ON runtime.task (parent_task_id);
