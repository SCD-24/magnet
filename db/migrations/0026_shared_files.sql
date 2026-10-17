-- Owning component: operational-store (shared folder metadata + audit roles; additive, idempotent).
-- Bytes live in the magnet-shared object bucket; this table holds the tenant's path -> object
-- mapping and a version for optimistic concurrency. Every mutation is audited by an event_log row
-- written in the same transaction (see packages/db/src/shared-files.ts).
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['computer_owner', 'platform_api_files', 'computer_service'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['platform_api_files', 'computer_service'] LOOP
    -- Same as 0012: keep SET (tests SET ROLE into these) but drop INHERIT so the RESTRICTIVE
    -- insert policies below do not bind the migrator.
    IF pg_has_role(current_user, r, 'USAGE')
       AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', r, current_user);
    END IF;
  END LOOP;
END
$$;

CREATE SCHEMA IF NOT EXISTS computer;

CREATE TABLE IF NOT EXISTS computer.shared_file (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  path text NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 1024),
  object_key text NOT NULL CHECK (char_length(object_key) BETWEEN 1 AND 512),
  size_bytes int NOT NULL CHECK (size_bytes >= 0),
  content_type text NOT NULL DEFAULT 'application/octet-stream',
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, path)
);

ALTER SCHEMA computer OWNER TO computer_owner;
ALTER TABLE computer.shared_file OWNER TO computer_owner;
ALTER TABLE computer.shared_file ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.shared_file FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.shared_file;
CREATE POLICY tenant_isolation ON computer.shared_file
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

-- Platform API acts for the signed-in user; the agent computer acts for an agent.
GRANT USAGE ON SCHEMA computer TO platform_api_files, computer_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.shared_file
  TO platform_api_files, computer_service;

-- Audit trail: each role may append only shared_file.* events with its own trust and source.
-- No SELECT on event_log.event, so inserts must not use RETURNING.
GRANT USAGE ON SCHEMA event_log TO platform_api_files, computer_service;
GRANT INSERT ON event_log.event TO platform_api_files, computer_service;

DROP POLICY IF EXISTS platform_api_files_insert_types ON event_log.event;
CREATE POLICY platform_api_files_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_files
  WITH CHECK (type LIKE 'shared_file.%' AND trust = 'user' AND source = 'platform-api');

DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%');
