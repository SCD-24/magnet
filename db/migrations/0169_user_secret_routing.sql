-- Owning component: operational-store (runtime schema; additive, idempotent).
-- Secret routing: a secret may cover only some URL path prefixes of its host and only some agents.
-- 1. Four columns on runtime.user_secret. Their defaults are the shape every row had before this
--    migration, so existing rows are not backfilled and behave exactly as before:
--    path_prefixes '{}' (no prefix: the secret is the host's default), agent_ids '{}' (all
--    agents), unscoped_default false, respect_existing_auth false.
-- 2. CHECKs. Up to 8 prefixes of at most 256 characters: a leading '/', segments of
--    [A-Za-z0-9._~-] (so no '%', no empty segment and no trailing '/', except the prefix '/'
--    itself), and no '.' or '..' segment. Up to 64 agent ids, each shaped like public.ulid.
-- 3. The conflict rule. A secret's keys are its prefixes, plus DEFAULT when it has no prefix or
--    unscoped_default is set. Two live (non-revoked) secrets of one user and host conflict when
--    they share a key and either both cover all agents (empty agent_ids) or both list agents and
--    the lists overlap. A secret for all agents and one for listed agents never conflict.
--    Keys and hosts are compared byte for byte, as stored, as the 0086 index compared hosts:
--    callers normalise first (they lower-case the prefixes of github.com, api.github.com and
--    uploads.github.com), the database does not fold case.
-- 4. Enforcement. The 0086 index (one live secret per user and host) becomes a partial unique
--    index over the old shape only (no prefixes, no agents), which still guards old rows without
--    any lock. A BEFORE INSERT/UPDATE trigger enforces the full rule: it takes a transaction
--    advisory lock per (user, host) so concurrent writers of one host queue, then raises
--    unique_violation (23505) with DETAIL set to the conflicting secret's name. Under READ
--    COMMITTED each statement in the trigger takes a fresh snapshot after the lock is granted,
--    so a writer that waited sees the row the other one committed.
--    The trigger function is SECURITY INVOKER: tenant_isolation already restricts the writer to
--    its own user's rows (WITH CHECK pins the new row's user_id to app.user_id), and those are
--    exactly the rows the rule compares against. Both writer roles (platform_api_secrets,
--    agent_worker_secrets) hold SELECT on the table, so no definer rights are needed.

-- 1. Columns.
ALTER TABLE runtime.user_secret
  ADD COLUMN IF NOT EXISTS path_prefixes text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS agent_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS unscoped_default boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS respect_existing_auth boolean NOT NULL DEFAULT false;

-- 2. CHECKs. Limits: 8 prefixes, 256 characters per prefix, 64 agent ids.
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

-- 3. Keys. 'DEFAULT' cannot collide with a prefix: every prefix starts with '/'.
CREATE OR REPLACE FUNCTION runtime.user_secret_route_keys(p text[], unscoped_default boolean)
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN cardinality(p) = 0 OR unscoped_default THEN p || 'DEFAULT'::text ELSE p END
$$;
ALTER FUNCTION runtime.user_secret_route_keys(text[], boolean) OWNER TO runtime_owner;

-- 4. Enforcement: the old-shape index, then the trigger.
DROP INDEX IF EXISTS runtime.user_secret_user_host_active;
CREATE UNIQUE INDEX IF NOT EXISTS user_secret_user_host_legacy
  ON runtime.user_secret (user_id, host)
  WHERE status <> 'revoked' AND path_prefixes = '{}' AND agent_ids = '{}';

-- The lock key hashes user_id and host; user_id is a ULID, so '|' cannot occur in it and the
-- joined text is unambiguous. The seed namespaces the key away from other advisory-lock users.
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
