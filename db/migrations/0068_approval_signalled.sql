ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS signalled_at timestamptz;

CREATE INDEX IF NOT EXISTS approval_unsignalled_idx
  ON policy.approval (decided_at)
  WHERE signalled_at IS NULL AND status IN ('approved', 'denied');

DROP POLICY IF EXISTS approval_sweep_read ON policy.approval;
CREATE POLICY approval_sweep_read ON policy.approval
  FOR SELECT TO policy_owner USING (current_user = 'policy_owner');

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
