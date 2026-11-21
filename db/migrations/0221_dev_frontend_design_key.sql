-- Owning component: operational-store (built-in skill keys; additive, idempotent).
-- 'dev-frontend-design' becomes the seventeenth built-in skill key: the named constraint
-- runtime.user_skills.user_skills_builtin_keys (0175) is replaced with the sixteen keys of 0175 plus
-- 'dev-frontend-design'. BUILTIN_SKILL_KEYS in packages/api-contract/src/skills.ts must match it.
-- 'dev-frontend-design' was a valid custom key before, so a user's key is renamed first, by the rules
-- of 0175: when a builtin=false row of runtime.user_skills holds it, or rows of skill_version,
-- skill_proposal or skill_setting hold it with no user_skills row (the history of a deleted custom
-- skill). runtime.agent_skill_optouts is not touched: 0185 dropped it. The new key is <key>-custom,
-- else <key>-custom-2, -3, ...: the first one that user has in none of the four tables. The mapping is built first, then applied to the
-- dependent tables and to user_skills last. FORCE RLS is lifted only for the rename and restored in
-- this same transaction. A rerun is a no-op.
DROP TABLE IF EXISTS pg_temp.skill_key_rename;
CREATE TEMP TABLE skill_key_rename (
  user_id public.ulid NOT NULL,
  old_key text NOT NULL,
  new_key text NOT NULL,
  PRIMARY KEY (user_id, old_key)
) ON COMMIT DROP;

DO $$
DECLARE
  new_keys constant text[] := ARRAY['dev-frontend-design'];
  clash record;
  candidate text;
  n integer;
BEGIN
  ALTER TABLE runtime.user_skills NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal NO FORCE ROW LEVEL SECURITY;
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
  UPDATE runtime.skill_setting t SET skill_key = m.new_key
  FROM skill_key_rename m
  WHERE t.user_id = m.user_id AND t.skill_key = m.old_key;
  UPDATE runtime.user_skills s SET key = m.new_key
  FROM skill_key_rename m
  WHERE s.user_id = m.user_id AND s.key = m.old_key;

  ALTER TABLE runtime.user_skills FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal FORCE ROW LEVEL SECURITY;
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
    'dev-test-health',
    'dev-frontend-design'
  ))
);
