DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_files') THEN
    EXECUTE 'GRANT platform_api_files TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
