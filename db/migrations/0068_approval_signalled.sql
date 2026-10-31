-- Owning component: operational-store (approval signal delivery; additive, idempotent).
-- signalled_at records that the Policy Guard delivered the approvalResolved signal for a
-- decided approval; NULL on a decided row means delivery is still owed.
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS signalled_at timestamptz;

CREATE INDEX IF NOT EXISTS approval_unsignalled_idx
  ON policy.approval (decided_at)
  WHERE signalled_at IS NULL AND status IN ('approved', 'denied');

-- policy.approval is FORCE RLS keyed on app.user_id, so a cross-user sweep sees nothing.
-- unsignalled_approvals (SECURITY DEFINER, owned by policy_owner) lists decided approvals whose
-- signal is unconfirmed across tenants; the current_user check holds only inside it (or an
-- explicit SET ROLE), never in an ordinary tenant session, where tenant_isolation still filters
-- reads. Writes remain governed by tenant_isolation.
DROP POLICY IF EXISTS approval_sweep_read ON policy.approval;
CREATE POLICY approval_sweep_read ON policy.approval
  FOR SELECT TO policy_owner USING (current_user = 'policy_owner');

-- Approvals decided within the last 30 seconds are skipped: the decider is still signalling.
CREATE OR REPLACE FUNCTION policy.unsignalled_approvals(p_limit int)
RETURNS TABLE (id public.ulid, user_id public.ulid, task_id public.ulid, status text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, policy, public
AS $$
  SELECT a.id, a.user_id, a.task_id, a.status
  FROM policy.approval a
  WHERE a.status IN ('approved', 'denied')
    AND a.signalled_at IS NULL
    AND a.expires_at > now()
    AND a.decided_at < now() - interval '30 seconds'
  ORDER BY a.decided_at, a.id
  LIMIT LEAST(GREATEST(p_limit, 1), 500)
$$;
ALTER FUNCTION policy.unsignalled_approvals(int) OWNER TO policy_owner;
REVOKE ALL ON FUNCTION policy.unsignalled_approvals(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.unsignalled_approvals(int) TO policy_owner;
