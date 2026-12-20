CREATE OR REPLACE FUNCTION computer.image_version_counts()
RETURNS TABLE (image_version text, count bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT v.image_version, count(*) FROM computer.vm v
  GROUP BY v.image_version
  ORDER BY v.image_version
$$;
ALTER FUNCTION computer.image_version_counts() OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.image_version_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.image_version_counts() TO computer_service;
