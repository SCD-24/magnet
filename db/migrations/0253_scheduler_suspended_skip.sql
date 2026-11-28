-- Owning component: operational-store (schema scheduling; additive, idempotent).
-- The task scheduler starts no run for a suspended account (0250, 0252). An event fire it drops
-- for that reason records one row here, in the same transaction, keyed on (trigger, matched
-- event). The fire dedupe reads it for definition and routine triggers alike, so an event seen
-- while suspended never starts a run later, when the drain re-reads its cursor lookback after the
-- account is restored. Events that arrive after the restore fire normally.
-- Rows are tenant data (user_id, tenant_isolation as scheduling."trigger"). A row goes with its
-- trigger (ON DELETE CASCADE), so deleting a trigger or purging a user's triggers is never
-- blocked. scheduler_service may read and insert rows, nothing more; no other role gets any
-- privilege.
-- Locks: CREATE TABLE on a new table; the foreign key takes SHARE ROW EXCLUSIVE on
-- scheduling."trigger" briefly while it is added.

CREATE TABLE IF NOT EXISTS scheduling.suspended_skip (
  trigger_id public.ulid NOT NULL REFERENCES scheduling."trigger" (id) ON DELETE CASCADE,
  matched_event_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  skipped_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trigger_id, matched_event_id)
);
ALTER TABLE scheduling.suspended_skip OWNER TO scheduling_owner;
ALTER TABLE scheduling.suspended_skip ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduling.suspended_skip FORCE ROW LEVEL SECURITY;
REVOKE ALL ON scheduling.suspended_skip FROM PUBLIC;
DROP POLICY IF EXISTS tenant_isolation ON scheduling.suspended_skip;
CREATE POLICY tenant_isolation ON scheduling.suspended_skip
  USING (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT ON scheduling.suspended_skip TO scheduler_service;
