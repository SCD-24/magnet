CREATE TABLE IF NOT EXISTS runtime.skill_version (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  key text NOT NULL,
  version integer NOT NULL,
  name text,
  description text,
  instructions text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('user', 'agent_proposal', 'rollback', 'reset')),
  proposal_id public.ulid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, key, version)
);

ALTER TABLE runtime.skill_version OWNER TO runtime_owner;
ALTER TABLE runtime.skill_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.skill_version FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.skill_version;
CREATE POLICY tenant_isolation ON runtime.skill_version
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_skills, runtime_service, agent_worker_skills;
GRANT SELECT, INSERT ON runtime.skill_version TO platform_api_skills;
GRANT SELECT ON runtime.skill_version TO runtime_service, agent_worker_skills;

CREATE OR REPLACE FUNCTION pg_temp.backfill_ulid() RETURNS text
LANGUAGE plpgsql VOLATILE
AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000);
  v_id text := '';
BEGIN
  FOR i IN 1..10 LOOP
    v_id := substr(alphabet, (ms % 32)::int + 1, 1) || v_id;
    ms := ms / 32;
  END LOOP;
  FOR i IN 1..16 LOOP
    v_id := v_id || substr(alphabet, floor(random() * 32)::int + 1, 1);
  END LOOP;
  RETURN v_id;
END
$$;

ALTER TABLE runtime.user_skills NO FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.skill_version NO FORCE ROW LEVEL SECURITY;

INSERT INTO runtime.skill_version (id, user_id, key, version, name, description, instructions, origin)
SELECT pg_temp.backfill_ulid(), s.user_id, s.key, 1, s.name, s.description, s.instructions, 'user'
FROM runtime.user_skills s
ON CONFLICT (user_id, key, version) DO NOTHING;

ALTER TABLE runtime.user_skills FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.skill_version FORCE ROW LEVEL SECURITY;
DROP FUNCTION pg_temp.backfill_ulid();
