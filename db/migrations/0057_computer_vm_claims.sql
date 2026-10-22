-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Every VM driver call is bracketed by a claim: pending_op names the operation in flight and
-- pending_until is its deadline. Both are set or both are null. The row state stays at its
-- settled value until the driver returns.
ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS pending_op text
    CHECK (pending_op IN ('start', 'reset', 'wake', 'pause', 'hibernate')),
  ADD COLUMN IF NOT EXISTS pending_until timestamptz;

ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_pending_pair;
ALTER TABLE computer.vm ADD CONSTRAINT vm_pending_pair
  CHECK ((pending_op IS NULL) = (pending_until IS NULL));

-- When the state last changed. A failed VM is retired this long after it failed, not after its
-- last activity. Rows from before this column count from the migration.
ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS state_changed_at timestamptz NOT NULL DEFAULT now();

-- The idle loop also ages out failed VMs, by failure time.
CREATE INDEX IF NOT EXISTS vm_failed_scan_idx
  ON computer.vm (state_changed_at) WHERE state = 'failed';

-- Replaces list_idle_vms (0028): a failed VM is idle since it failed.
CREATE OR REPLACE FUNCTION computer.list_idle_vms(
  p_state text, p_before timestamptz, p_limit int
) RETURNS TABLE (id public.ulid, user_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT s.id, s.user_id FROM (
    (SELECT v.id, v.user_id, v.last_active_at AS since FROM computer.vm v
     WHERE p_state <> 'failed' AND v.state = p_state AND v.last_active_at <= p_before
     ORDER BY v.last_active_at LIMIT p_limit)
    UNION ALL
    (SELECT v.id, v.user_id, v.state_changed_at AS since FROM computer.vm v
     WHERE p_state = 'failed' AND v.state = 'failed' AND v.state_changed_at <= p_before
     ORDER BY v.state_changed_at LIMIT p_limit)
  ) s
  ORDER BY s.since
  LIMIT p_limit
$$;
ALTER FUNCTION computer.list_idle_vms(text, timestamptz, int) OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.list_idle_vms(text, timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.list_idle_vms(text, timestamptz, int) TO computer_service;

-- The stale-claim sweep scans claims by deadline, and pre-claim rows stuck in starting.
CREATE INDEX IF NOT EXISTS vm_pending_scan_idx
  ON computer.vm (pending_until) WHERE pending_op IS NOT NULL OR state = 'starting';

-- Like list_idle_vms (0028): reads across tenants through the idle_scan policy. A starting row
-- without a claim was started by an instance from before claims existed; it is stale only once
-- it has been starting since p_start_before (now minus the claim timeout), so a rolling
-- deploy does not fail a start the old instance is still driving. Each arm implies the
-- vm_pending_scan_idx predicate.
DROP FUNCTION IF EXISTS computer.list_stale_vms(timestamptz, int);
CREATE OR REPLACE FUNCTION computer.list_stale_vms(
  p_now timestamptz, p_start_before timestamptz, p_limit int
) RETURNS TABLE (id public.ulid, user_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT v.id, v.user_id FROM computer.vm v
  WHERE (v.pending_op IS NOT NULL AND v.pending_until <= p_now)
     OR (v.state = 'starting' AND v.pending_op IS NULL AND v.last_active_at <= p_start_before)
  ORDER BY v.pending_until NULLS FIRST
  LIMIT p_limit
$$;
ALTER FUNCTION computer.list_stale_vms(timestamptz, timestamptz, int) OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.list_stale_vms(timestamptz, timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.list_stale_vms(timestamptz, timestamptz, int)
  TO computer_service;
