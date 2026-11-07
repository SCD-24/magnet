-- platform_api_secrets may delete revoked secret rows only (0086 granted no DELETE).
-- The restrictive policy ANDs with tenant_isolation, so other tenants' rows stay untouched.
-- agent_worker_secrets keeps no DELETE.
GRANT DELETE ON runtime.user_secret TO platform_api_secrets;

DROP POLICY IF EXISTS user_secret_delete_revoked_only ON runtime.user_secret;
CREATE POLICY user_secret_delete_revoked_only ON runtime.user_secret
  AS RESTRICTIVE FOR DELETE TO platform_api_secrets
  USING (status = 'revoked');
