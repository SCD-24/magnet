GRANT DELETE ON runtime.user_secret TO platform_api_secrets;

DROP POLICY IF EXISTS user_secret_delete_revoked_only ON runtime.user_secret;
CREATE POLICY user_secret_delete_revoked_only ON runtime.user_secret
  AS RESTRICTIVE FOR DELETE TO platform_api_secrets
  USING (status = 'revoked');
