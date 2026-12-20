DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_agent_templates') THEN
    CREATE ROLE platform_api_agent_templates NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_agent_templates', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_agent_templates TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.user_agent_templates (
  user_id public.ulid NOT NULL,
  key text NOT NULL,
  builtin boolean NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  description text NOT NULL CHECK (char_length(description) <= 300),
  instructions text NOT NULL CHECK (char_length(instructions) BETWEEN 1 AND 16000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key),
  CHECK (
    (builtin AND key IN ('assistant', 'coordinator', 'dev', 'design', 'qa', 'pm'))
    OR (NOT builtin AND key ~ '^custom-[0-7][0-9A-HJKMNP-TV-Z]{25}$')
  )
);

ALTER TABLE runtime.user_agent_templates OWNER TO runtime_owner;
ALTER TABLE runtime.user_agent_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_agent_templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_agent_templates;
CREATE POLICY tenant_isolation ON runtime.user_agent_templates
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_agent_templates;
GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.user_agent_templates TO platform_api_agent_templates;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_agent_templates TO magnet_platform_api;
  END IF;
END
$$;
