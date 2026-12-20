DROP POLICY IF EXISTS token_sweep_read ON policy.execution_token;
CREATE POLICY token_sweep_read ON policy.execution_token
  FOR SELECT TO policy_owner USING (current_user = 'policy_owner');
DROP POLICY IF EXISTS room_chain_sweep_read ON policy.room_chain_approval;
CREATE POLICY room_chain_sweep_read ON policy.room_chain_approval
  FOR SELECT TO policy_owner USING (current_user = 'policy_owner');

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
