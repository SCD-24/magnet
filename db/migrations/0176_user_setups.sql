-- Owning component: operational-store (per-user saved setups and the setup a custom template
-- points at; additive, idempotent).
-- A row of runtime.user_setup is one of the user's saved setups (key 'custom-<lowercase ulid>',
-- which fits the general setup key pattern below): a title, a description, the tool grants
-- ({tool_id, version, actions} objects), the skill keys and whether sub-agents are allowed. Platform API writes and reads the rows; it enforces the cap of 20 saved
-- setups per user under a per-user advisory lock, as it does the custom-template cap.
-- runtime.user_agent_templates.setup_key names the setup a template uses. NULL means: for a
-- built-in override row, the built-in's own setup; for a custom template, General. The pattern is
-- generic on purpose, so built-in and saved setup keys both fit. A rerun is a no-op.
-- The tools and skills caps (20 and 32) are SETUP_TOOLS_MAX and SETUP_SKILLS_MAX of
-- packages/api-contract/src/setups.ts; Platform API refuses a larger setup before it inserts.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_setups') THEN
    CREATE ROLE platform_api_setups NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_setups', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_setups TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.user_setup (
  user_id public.ulid NOT NULL,
  key text NOT NULL CHECK (key ~ '^custom-[0-7][0-9a-hjkmnp-tv-z]{25}$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 300),
  tools jsonb NOT NULL CHECK (jsonb_typeof(tools) = 'array' AND jsonb_array_length(tools) <= 20),
  skills text[] NOT NULL DEFAULT '{}' CHECK (cardinality(skills) <= 32),
  sub_agents boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

ALTER TABLE runtime.user_setup OWNER TO runtime_owner;
ALTER TABLE runtime.user_setup ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_setup FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_setup;
CREATE POLICY tenant_isolation ON runtime.user_setup
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_setups;
GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.user_setup TO platform_api_setups;

ALTER TABLE runtime.user_agent_templates ADD COLUMN IF NOT EXISTS setup_key text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.user_agent_templates'::regclass
      AND conname = 'user_agent_templates_setup_key'
  ) THEN
    ALTER TABLE runtime.user_agent_templates ADD CONSTRAINT user_agent_templates_setup_key
      CHECK (setup_key IS NULL OR setup_key ~ '^[a-z][a-z0-9-]{0,63}$');
  END IF;
END
$$;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_setups TO magnet_platform_api;
  END IF;
END
$$;
