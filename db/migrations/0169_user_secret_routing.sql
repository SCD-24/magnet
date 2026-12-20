ALTER TABLE runtime.user_secret
  ADD COLUMN IF NOT EXISTS path_prefixes text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS agent_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS unscoped_default boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS respect_existing_auth boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION runtime.user_secret_prefixes_valid(p text[])
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT cardinality(p) <= 8
    AND coalesce(array_ndims(p), 1) = 1
    AND NOT EXISTS (
      SELECT 1 FROM unnest(p) AS e
      WHERE e IS NULL
        OR char_length(e) > 256
        OR e !~ '^(/|(/[A-Za-z0-9._~-]+)+)$'
        OR e ~ '(^|/)\.\.?(/|$)'
    )
$$;

CREATE OR REPLACE FUNCTION runtime.user_secret_agent_ids_valid(a text[])
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT cardinality(a) <= 64
    AND coalesce(array_ndims(a), 1) = 1
    AND NOT EXISTS (
      SELECT 1 FROM unnest(a) AS e WHERE e IS NULL OR e !~ '^[0-9A-HJKMNP-TV-Z]{26}$'
    )
$$;

ALTER FUNCTION runtime.user_secret_prefixes_valid(text[]) OWNER TO runtime_owner;
ALTER FUNCTION runtime.user_secret_agent_ids_valid(text[]) OWNER TO runtime_owner;

ALTER TABLE runtime.user_secret DROP CONSTRAINT IF EXISTS user_secret_path_prefixes_check;
ALTER TABLE runtime.user_secret ADD CONSTRAINT user_secret_path_prefixes_check
  CHECK (runtime.user_secret_prefixes_valid(path_prefixes));
ALTER TABLE runtime.user_secret DROP CONSTRAINT IF EXISTS user_secret_agent_ids_check;
ALTER TABLE runtime.user_secret ADD CONSTRAINT user_secret_agent_ids_check
  CHECK (runtime.user_secret_agent_ids_valid(agent_ids));

CREATE OR REPLACE FUNCTION runtime.user_secret_route_keys(p text[], unscoped_default boolean)
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN cardinality(p) = 0 OR unscoped_default THEN p || 'DEFAULT'::text ELSE p END
$$;
ALTER FUNCTION runtime.user_secret_route_keys(text[], boolean) OWNER TO runtime_owner;

DROP INDEX IF EXISTS runtime.user_secret_user_host_active;
CREATE UNIQUE INDEX IF NOT EXISTS user_secret_user_host_legacy
  ON runtime.user_secret (user_id, host)
  WHERE status <> 'revoked' AND path_prefixes = '{}' AND agent_ids = '{}';

CREATE OR REPLACE FUNCTION runtime.user_secret_route_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, runtime
AS $$
DECLARE
  lock_seed constant bigint := 169;
  v_keys text[];
  v_name text;
BEGIN
  IF NEW.status = 'revoked' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id || '|' || NEW.host, lock_seed));
  v_keys := runtime.user_secret_route_keys(NEW.path_prefixes, NEW.unscoped_default);
  SELECT s.name INTO v_name FROM runtime.user_secret s
  WHERE s.user_id = NEW.user_id AND s.host = NEW.host AND s.status <> 'revoked'
    AND s.id <> NEW.id
    AND runtime.user_secret_route_keys(s.path_prefixes, s.unscoped_default) && v_keys
    AND ((cardinality(s.agent_ids) = 0 AND cardinality(NEW.agent_ids) = 0)
      OR s.agent_ids && NEW.agent_ids)
  ORDER BY s.created_at, s.name
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'user secret route conflict'
      USING ERRCODE = 'unique_violation', DETAIL = v_name,
        CONSTRAINT = 'user_secret_route_conflict', TABLE = 'user_secret', SCHEMA = 'runtime';
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION runtime.user_secret_route_guard() OWNER TO runtime_owner;

DROP TRIGGER IF EXISTS user_secret_route_guard ON runtime.user_secret;
CREATE TRIGGER user_secret_route_guard
  BEFORE INSERT OR UPDATE OF user_id, host, path_prefixes, agent_ids, unscoped_default, status
  ON runtime.user_secret
  FOR EACH ROW EXECUTE FUNCTION runtime.user_secret_route_guard();
