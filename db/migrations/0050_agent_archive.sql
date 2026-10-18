-- Owning component: operational-store (agent archive, issue #266; additive, idempotent).
-- An archived agent keeps its row, definitions, handle claim and history, but is hidden from the
-- runtime view and from routing: registry.agent.status becomes 'archived' and archived_at records
-- when. The status check keeps the existing 'active' and 'paused' values. No RLS policy or grant change: registry_service already UPDATEs registry.agent under the existing
-- tenant isolation, and registry.list_trigger_sources already selects status = 'active'.
ALTER TABLE registry.agent ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- Existing volumes can hold agent rows whose status predates this check (0002 left status as free
-- text): normalize case/whitespace first, then map any other non-null value to 'active' (the only
-- status the stack ever wrote), so ADD CONSTRAINT below cannot fail with 23514. Both UPDATEs are
-- no-ops on a clean or already migrated database. registry.agent has FORCE ROW LEVEL SECURITY, so
-- as in 0021 FORCE is lifted only for these UPDATEs (the migrator has no app.user_id and would see
-- no rows) and restored in this same transaction (one transaction per migration file).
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
