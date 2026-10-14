-- Owning component: operational-store (foundation shared by all stores).
CREATE EXTENSION IF NOT EXISTS vector;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'ulid' AND n.nspname = 'public'
  ) THEN
    CREATE DOMAIN public.ulid AS text CHECK (VALUE ~ '^[0-9A-HJKMNP-TV-Z]{26}$');
  END IF;
END
$$;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY[
    'registry_owner', 'tools_owner', 'policy_owner', 'runtime_owner',
    'scheduling_owner', 'event_log_owner', 'history_owner', 'memory_owner'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
  END LOOP;
END
$$;

CREATE SCHEMA IF NOT EXISTS registry;
CREATE SCHEMA IF NOT EXISTS tools;
CREATE SCHEMA IF NOT EXISTS policy;
CREATE SCHEMA IF NOT EXISTS runtime;
CREATE SCHEMA IF NOT EXISTS scheduling;
CREATE SCHEMA IF NOT EXISTS event_log;
CREATE SCHEMA IF NOT EXISTS history;
CREATE SCHEMA IF NOT EXISTS memory;

ALTER SCHEMA registry OWNER TO registry_owner;
ALTER SCHEMA tools OWNER TO tools_owner;
ALTER SCHEMA policy OWNER TO policy_owner;
ALTER SCHEMA runtime OWNER TO runtime_owner;
ALTER SCHEMA scheduling OWNER TO scheduling_owner;
ALTER SCHEMA event_log OWNER TO event_log_owner;
ALTER SCHEMA history OWNER TO history_owner;
ALTER SCHEMA memory OWNER TO memory_owner;
