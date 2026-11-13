-- Owning component: policy-engine (retention sweep; additive, idempotent).
-- The Policy Guard sweeps expired execution tokens and room-chain scopes past their retention,
-- and moves approvals left pending past expiry to 'expired' (services/policy-guard/src/sweep.rs).
-- The three tables are FORCE RLS keyed on app.user_id, so a cross-user sweep sees nothing.
-- As approval_sweep_read (0068): policy_owner may SELECT, but only while current_user is
-- policy_owner, inside the SECURITY DEFINER function below; it returns only user ids. Every
-- delete and update then runs in a transaction scoped to that user, under tenant_isolation.
DROP POLICY IF EXISTS token_sweep_read ON policy.execution_token;
CREATE POLICY token_sweep_read ON policy.execution_token
  FOR SELECT TO policy_owner USING (current_user = 'policy_owner');
DROP POLICY IF EXISTS room_chain_sweep_read ON policy.room_chain_approval;
CREATE POLICY room_chain_sweep_read ON policy.room_chain_approval
  FOR SELECT TO policy_owner USING (current_user = 'policy_owner');

-- Users with a token or room-chain scope expired more than p_retention_secs ago, or an approval
-- still pending past its expiry; at most p_limit (capped at 500), in user id order.
CREATE OR REPLACE FUNCTION policy.sweep_users(p_retention_secs double precision, p_limit int)
RETURNS TABLE (user_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, policy, public
AS $$
  SELECT u.user_id FROM (
    SELECT t.user_id FROM policy.execution_token t
    WHERE t.expires_at < now() - make_interval(secs => p_retention_secs)
    UNION
    SELECT r.user_id FROM policy.room_chain_approval r
    WHERE r.expires_at < now() - make_interval(secs => p_retention_secs)
    UNION
    SELECT a.user_id FROM policy.approval a
    WHERE a.status = 'pending' AND a.expires_at <= now()
  ) u
  ORDER BY u.user_id
  LIMIT LEAST(GREATEST(p_limit, 1), 500)
$$;
ALTER FUNCTION policy.sweep_users(double precision, int) OWNER TO policy_owner;
REVOKE ALL ON FUNCTION policy.sweep_users(double precision, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.sweep_users(double precision, int) TO policy_owner;
