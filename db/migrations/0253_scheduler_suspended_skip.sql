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
