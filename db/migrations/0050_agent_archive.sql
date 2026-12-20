ALTER TABLE registry.agent ADD COLUMN IF NOT EXISTS archived_at timestamptz;

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
UPDATE registry.agent SET status = lower(btrim(status))
  WHERE status IS NOT NULL AND status <> lower(btrim(status))
    AND lower(btrim(status)) IN ('active', 'paused', 'archived');
UPDATE registry.agent SET status = 'active'
  WHERE status IS NOT NULL AND status NOT IN ('active', 'paused', 'archived');
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'registry.agent'::regclass AND conname = 'agent_status_check'
  ) THEN
    ALTER TABLE registry.agent ADD CONSTRAINT agent_status_check
      CHECK (status IS NULL OR status IN ('active', 'paused', 'archived'));
  END IF;
END
$$;
