-- Owning component: operational-store (agent archive, issue #266; additive, idempotent).
-- An archived agent keeps its row, definitions, handle claim and history, but is hidden from the
-- runtime view and from routing: registry.agent.status becomes 'archived' and archived_at records
-- when. The status check keeps the existing 'active' and 'paused' values. No RLS or grant change: registry_service already UPDATEs registry.agent under the existing
-- tenant isolation, and registry.list_trigger_sources already selects status = 'active'.
ALTER TABLE registry.agent ADD COLUMN IF NOT EXISTS archived_at timestamptz;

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
