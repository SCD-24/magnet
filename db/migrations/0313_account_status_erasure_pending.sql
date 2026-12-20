SET LOCAL lock_timeout = '5s';

GRANT SELECT ON registry.erasure_request TO registry_owner;
DROP POLICY IF EXISTS status_read ON registry.erasure_request;
CREATE POLICY status_read ON registry.erasure_request FOR SELECT TO registry_owner
  USING (current_user = 'registry_owner');

CREATE OR REPLACE FUNCTION registry.get_account_status(p_user public.ulid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT coalesce(
    (SELECT CASE
        WHEN s.status = 'approved' AND EXISTS (
          SELECT 1 FROM registry.erasure_request e
           WHERE e.user_id = p_user AND e.state IN ('pending', 'running')
        ) THEN 'erasure_pending'
        ELSE s.status
      END
      FROM registry.account_status s WHERE s.user_id = p_user),
    'pending')
$$;

ALTER FUNCTION registry.get_account_status(public.ulid) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION registry.get_account_status(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.get_account_status(public.ulid) TO registry_service;
GRANT EXECUTE ON FUNCTION registry.get_account_status(public.ulid) TO scheduler_service;
