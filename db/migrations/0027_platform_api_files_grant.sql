-- Owning component: operational-store (additive, idempotent).
-- The dev platform-api role may SET ROLE platform_api_files, which its shared-files pool does on
-- connect, so shared_file.* audit events carry the role-bound trust and source (see 0026). It does
-- not inherit the role: every other platform-api query keeps its existing privileges.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_files') THEN
    EXECUTE 'GRANT platform_api_files TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
