-- Owning component: operational-store (runtime schema; additive, idempotent).
-- Multi-header secrets: one secret of scheme 'headers' sends 2 to 4 headers to its host. The row
-- holds their metadata only; the values live only in Vault and are never stored in Postgres.
-- 1. Column injections on runtime.user_secret, default '[]', which every existing row satisfies,
--    so nothing is backfilled. The table-level grants of 0086 cover it, and its RLS is unchanged.
-- 2. The scheme CHECK of 0086 also allows 'headers'.
-- 3. CHECK. A 'headers' row holds a JSON array of 2 to 4 objects, each with exactly the keys
--    in, name and secret (so never a value): in is 'header', name is an RFC 9110 token of at most
--    128 characters, secret is a boolean. Names differ ignoring case and at least one secret is
--    true. A row of any other scheme holds '[]'.

-- 1. Column.
ALTER TABLE runtime.user_secret
  ADD COLUMN IF NOT EXISTS injections jsonb NOT NULL DEFAULT '[]';

-- 2. Scheme.
ALTER TABLE runtime.user_secret DROP CONSTRAINT IF EXISTS user_secret_scheme_check;
ALTER TABLE runtime.user_secret ADD CONSTRAINT user_secret_scheme_check
  CHECK (scheme IN ('bearer', 'basic', 'header', 'headers'));

-- 3. CHECK. One entry first; the nested CASE keeps the key operators off non-objects, and
--    coalesce turns the NULL of a missing key into a rejection.
CREATE OR REPLACE FUNCTION runtime.user_secret_injection_valid(e jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(e) = 'object' THEN coalesce(
    e - ARRAY['in', 'name', 'secret'] = '{}'::jsonb
    AND e -> 'in' = '"header"'::jsonb
    AND jsonb_typeof(e -> 'name') = 'string'
    AND e ->> 'name' ~ '^[A-Za-z0-9!#$%&''*+.^_`|~-]{1,128}$'
    AND jsonb_typeof(e -> 'secret') = 'boolean',
    false)
  ELSE false END
$$;

-- The CASE order matters: the array functions raise on anything that is not an array.
CREATE OR REPLACE FUNCTION runtime.user_secret_injections_valid(scheme text, i jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN scheme <> 'headers' THEN i = '[]'::jsonb
    WHEN jsonb_typeof(i) <> 'array' THEN false
    ELSE jsonb_array_length(i) BETWEEN 2 AND 4
      AND (SELECT bool_and(runtime.user_secret_injection_valid(e))
             AND count(DISTINCT lower(e ->> 'name')) = count(*)
             AND bool_or(e -> 'secret' = 'true'::jsonb)
           FROM jsonb_array_elements(i) AS e)
  END
$$;

ALTER FUNCTION runtime.user_secret_injection_valid(jsonb) OWNER TO runtime_owner;
ALTER FUNCTION runtime.user_secret_injections_valid(text, jsonb) OWNER TO runtime_owner;

ALTER TABLE runtime.user_secret DROP CONSTRAINT IF EXISTS user_secret_injections_check;
ALTER TABLE runtime.user_secret ADD CONSTRAINT user_secret_injections_check
  CHECK (runtime.user_secret_injections_valid(scheme, injections));
