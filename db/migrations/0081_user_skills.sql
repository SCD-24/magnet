DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['platform_api_skills', 'agent_worker_skills'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
    -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
    IF pg_has_role(current_user, r, 'USAGE')
       AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      EXECUTE format('GRANT %I TO CURRENT_USER WITH INHERIT FALSE, SET TRUE', r);
    END IF;
  END LOOP;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.user_skills (
  user_id public.ulid NOT NULL,
  key text NOT NULL,
  builtin boolean NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 300),
  instructions text NOT NULL CHECK (char_length(instructions) BETWEEN 1 AND 16000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key),
  CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  CHECK (
    builtin = (key IN ('install-non-debian-app', 'share-screenshot-or-file', 'web-research'))
  )
);

CREATE TABLE IF NOT EXISTS runtime.agent_skill_optouts (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  skill_key text NOT NULL CHECK (skill_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  PRIMARY KEY (user_id, agent_id, skill_key)
);

ALTER TABLE runtime.user_skills OWNER TO runtime_owner;
ALTER TABLE runtime.user_skills ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_skills FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_skills;
CREATE POLICY tenant_isolation ON runtime.user_skills
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.agent_skill_optouts OWNER TO runtime_owner;
ALTER TABLE runtime.agent_skill_optouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.agent_skill_optouts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.agent_skill_optouts;
CREATE POLICY tenant_isolation ON runtime.agent_skill_optouts
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_skills, runtime_service, agent_worker_skills;
GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.user_skills, runtime.agent_skill_optouts
  TO platform_api_skills;
GRANT SELECT ON runtime.user_skills, runtime.agent_skill_optouts
  TO runtime_service, agent_worker_skills;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_skills TO magnet_platform_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker') THEN
    GRANT agent_worker_skills TO magnet_agent_worker;
  END IF;
END
$$;
