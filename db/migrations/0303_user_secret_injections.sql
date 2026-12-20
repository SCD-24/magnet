ALTER TABLE runtime.user_secret
  ADD COLUMN IF NOT EXISTS injections jsonb NOT NULL DEFAULT '[]';

ALTER TABLE runtime.user_secret DROP CONSTRAINT IF EXISTS user_secret_scheme_check;
ALTER TABLE runtime.user_secret ADD CONSTRAINT user_secret_scheme_check
  CHECK (scheme IN ('bearer', 'basic', 'header', 'headers'));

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
