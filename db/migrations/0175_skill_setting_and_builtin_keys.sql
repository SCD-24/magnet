-- Owning component: operational-store (per-agent skill settings and built-in skill keys; additive,
-- idempotent).
-- runtime.skill_setting says whether one skill is on for one agent (agent_id set) or for every
-- agent of the user (agent_id NULL, the user's default). source says who wrote the row: the user,
-- or an agent setup. A user default is always the user's own. Platform API writes the rows; the
-- agent runtime (runtime_service) and the agent worker (agent_worker_skills) read them.
-- Every row of runtime.agent_skill_optouts (0081) is copied as an enabled=false agent row, and two
-- triggers on that table mirror each opt-out insert and delete into skill_setting.
-- runtime.user_skills.builtin must equal "key is a built-in skill key": the sixteen keys of the
-- named constraint user_skills_builtin_keys are the single list; BUILTIN_SKILL_KEYS in
-- packages/api-contract/src/skills.ts must match it. A rerun is a no-op.
CREATE TABLE IF NOT EXISTS runtime.skill_setting (
  user_id public.ulid NOT NULL,
  -- NULL is the user's default for every agent.
  agent_id public.ulid,
  skill_key text NOT NULL CHECK (skill_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  enabled boolean NOT NULL,
  source text NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'setup')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (agent_id IS NOT NULL OR source = 'user')
);
-- agent_id is cast to text: '' is not a valid ulid, so COALESCE over the domain would fail.
CREATE UNIQUE INDEX IF NOT EXISTS skill_setting_user_agent_key
  ON runtime.skill_setting (user_id, COALESCE(agent_id::text, ''), skill_key);

ALTER TABLE runtime.skill_setting OWNER TO runtime_owner;
ALTER TABLE runtime.skill_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.skill_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.skill_setting;
CREATE POLICY tenant_isolation ON runtime.skill_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.skill_setting TO platform_api_skills;
GRANT SELECT ON runtime.skill_setting TO runtime_service, agent_worker_skills;

-- Every per-agent opt-out becomes an enabled=false agent row. As in 0129, FORCE RLS is lifted only
-- for the copy (the migrator has no app.user_id) on the two tables touched, and restored in this
-- same transaction.
ALTER TABLE runtime.skill_setting NO FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.agent_skill_optouts NO FORCE ROW LEVEL SECURITY;

INSERT INTO runtime.skill_setting (user_id, agent_id, skill_key, enabled, source)
SELECT user_id, agent_id, skill_key, false, 'user'
FROM runtime.agent_skill_optouts
ON CONFLICT DO NOTHING;

ALTER TABLE runtime.skill_setting FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.agent_skill_optouts FORCE ROW LEVEL SECURITY;

-- The eleven dev-* keys were valid custom keys before. A user's key is renamed when it is one of
-- them and either a builtin=false row of runtime.user_skills holds it, or rows of skill_version,
-- skill_proposal, agent_skill_optouts or skill_setting hold it with no user_skills row (the history
-- of a deleted custom skill). The new key is <key>-custom, else <key>-custom-2, -3, ...: the first
-- one that user has in none of the five tables. The mapping is built first, then applied to the
-- dependent tables and to user_skills last. FORCE RLS is lifted only for the rename and restored in
-- this same transaction.
DROP TABLE IF EXISTS pg_temp.skill_key_rename;
CREATE TEMP TABLE skill_key_rename (
  user_id public.ulid NOT NULL,
  old_key text NOT NULL,
  new_key text NOT NULL,
  PRIMARY KEY (user_id, old_key)
) ON COMMIT DROP;

DO $$
DECLARE
  new_keys constant text[] := ARRAY[
    'dev-workflow', 'dev-after-pr', 'dev-setup', 'dev-map', 'dev-plan', 'dev-implement',
    'dev-tests', 'dev-review', 'dev-debug', 'dev-standards', 'dev-test-health'
  ];
  clash record;
  candidate text;
  n integer;
BEGIN
  ALTER TABLE runtime.user_skills NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.agent_skill_optouts NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_setting NO FORCE ROW LEVEL SECURITY;

  FOR clash IN
    SELECT s.user_id, s.key
    FROM runtime.user_skills s
    WHERE NOT s.builtin AND s.key = ANY (new_keys)
    UNION
    SELECT d.user_id, d.key
    FROM (
      SELECT user_id, key FROM runtime.skill_version
      UNION ALL
      SELECT user_id, key FROM runtime.skill_proposal
      UNION ALL
      SELECT user_id, skill_key FROM runtime.agent_skill_optouts
      UNION ALL
      SELECT user_id, skill_key FROM runtime.skill_setting
    ) d
    WHERE d.key = ANY (new_keys)
      AND NOT EXISTS (
        SELECT 1 FROM runtime.user_skills s WHERE s.user_id = d.user_id AND s.key = d.key
      )
  LOOP
    n := 1;
    LOOP
      candidate := clash.key || '-custom' || CASE WHEN n = 1 THEN '' ELSE '-' || n END;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM runtime.user_skills WHERE user_id = clash.user_id AND key = candidate
        UNION ALL
        SELECT 1 FROM runtime.skill_version WHERE user_id = clash.user_id AND key = candidate
        UNION ALL
        SELECT 1 FROM runtime.skill_proposal WHERE user_id = clash.user_id AND key = candidate
        UNION ALL
        SELECT 1 FROM runtime.agent_skill_optouts
        WHERE user_id = clash.user_id AND skill_key = candidate
        UNION ALL
        SELECT 1 FROM runtime.skill_setting WHERE user_id = clash.user_id AND skill_key = candidate
      );
      n := n + 1;
    END LOOP;
    INSERT INTO skill_key_rename (user_id, old_key, new_key)
    VALUES (clash.user_id, clash.key, candidate);
    RAISE NOTICE 'skill key renamed: % -> % (user %)', clash.key, candidate, clash.user_id;
  END LOOP;

  -- Dependent rows first, user_skills last.
  UPDATE runtime.skill_version v SET key = m.new_key
  FROM skill_key_rename m
  WHERE v.user_id = m.user_id AND v.key = m.old_key;
  UPDATE runtime.skill_proposal p SET key = m.new_key
  FROM skill_key_rename m
  WHERE p.user_id = m.user_id AND p.key = m.old_key;
  UPDATE runtime.agent_skill_optouts o SET skill_key = m.new_key
  FROM skill_key_rename m
  WHERE o.user_id = m.user_id AND o.skill_key = m.old_key;
  UPDATE runtime.skill_setting t SET skill_key = m.new_key
  FROM skill_key_rename m
  WHERE t.user_id = m.user_id AND t.skill_key = m.old_key;
  UPDATE runtime.user_skills s SET key = m.new_key
  FROM skill_key_rename m
  WHERE s.user_id = m.user_id AND s.key = m.old_key;

  ALTER TABLE runtime.user_skills FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.agent_skill_optouts FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_setting FORCE ROW LEVEL SECURITY;
END
$$;

ALTER TABLE runtime.user_skills DROP CONSTRAINT IF EXISTS user_skills_builtin_keys;
ALTER TABLE runtime.user_skills ADD CONSTRAINT user_skills_builtin_keys CHECK (
  builtin = (key IN (
    'install-non-debian-app',
    'share-screenshot-or-file',
    'web-research',
    'report-from-files',
    'check-before-done',
    'dev-workflow',
    'dev-after-pr',
    'dev-setup',
    'dev-map',
    'dev-plan',
    'dev-implement',
    'dev-tests',
    'dev-review',
    'dev-debug',
    'dev-standards',
    'dev-test-health'
  ))
);

-- Mirror of runtime.agent_skill_optouts into runtime.skill_setting. An opt-out insert switches the
-- skill off for that agent. An opt-out delete returns the agent to its default: it removes only an
-- enabled=false row the user wrote, never a setup row or an explicit on. It runs as the caller
-- (platform_api_skills, the only writer of opt-outs) under the caller's app.user_id. There is no
-- UPDATE trigger.
CREATE OR REPLACE FUNCTION runtime.mirror_skill_optout() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, runtime
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO runtime.skill_setting (user_id, agent_id, skill_key, enabled, source)
    VALUES (NEW.user_id, NEW.agent_id, NEW.skill_key, false, 'user')
    ON CONFLICT (user_id, (COALESCE(agent_id::text, '')), skill_key)
    DO UPDATE SET enabled = false, source = 'user', updated_at = now();
    RETURN NEW;
  END IF;
  DELETE FROM runtime.skill_setting
  WHERE user_id = OLD.user_id AND agent_id = OLD.agent_id AND skill_key = OLD.skill_key
    AND enabled = false AND source = 'user';
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.mirror_skill_optout() OWNER TO runtime_owner;

DROP TRIGGER IF EXISTS skill_optout_mirror_insert ON runtime.agent_skill_optouts;
CREATE TRIGGER skill_optout_mirror_insert
  AFTER INSERT ON runtime.agent_skill_optouts
  FOR EACH ROW EXECUTE FUNCTION runtime.mirror_skill_optout();
DROP TRIGGER IF EXISTS skill_optout_mirror_delete ON runtime.agent_skill_optouts;
CREATE TRIGGER skill_optout_mirror_delete
  AFTER DELETE ON runtime.agent_skill_optouts
  FOR EACH ROW EXECUTE FUNCTION runtime.mirror_skill_optout();
