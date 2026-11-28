-- Owning component: operational-store (built-in skill keys; additive, idempotent).
-- The nineteen engineering pattern skill keys become built-in keys: the named constraint
-- runtime.user_skills.user_skills_builtin_keys (last replaced by 0222) is replaced with its
-- eighteen keys plus the nineteen. RESERVED_SKILL_KEYS in packages/api-contract/src/skills.ts must
-- match it. Each new key was a valid custom key before, so a user's key is renamed first, by the
-- rules of 0221: when a builtin=false row of runtime.user_skills holds it, or rows of
-- skill_version, skill_proposal or skill_setting hold it with no user_skills row (the history of a
-- deleted custom skill). The new key is <key>-custom, else <key>-custom-2, -3, ...: the first one
-- that user has in none of the four tables. The mapping is built first, then applied to the
-- dependent tables and to user_skills last. A saved setup lists skill keys too
-- (runtime.user_setup.skills, 0176): its entries in the mapping take the new key, in place. Setups
-- do not add to the mapping, so an entry that is not a key of that user's mapping stays as it is.
-- A sub-agent's skill snapshot (runtime.sub_agent.skills, a jsonb array, 0147) is rewritten the
-- same way, so a running sub-agent keeps the renamed custom skill. It adds no mapping either.
-- FORCE RLS is lifted only for the rename and restored in the same transaction. A rerun is a no-op.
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
    'test-builders',
    'adapters-for-unowned-classes',
    'composite-services',
    'decorators',
    'composition-root',
    'fakes',
    'strategy',
    'resilience',
    'repository-and-unit-of-work',
    'idempotency-and-outbox',
    'expand-contract-migrations',
    'optimistic-concurrency',
    'caching-strategy',
    'state-machines',
    'value-objects',
    'module-boundaries',
    'api-compatibility',
    'observability',
    'architecture-decision-records'
  ];
  clash record;
  candidate text;
  n integer;
BEGIN
  ALTER TABLE runtime.user_skills NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_setting NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.user_setup NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.sub_agent NO FORCE ROW LEVEL SECURITY;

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
  -- One pass per setup rebuilds the whole array: a joined UPDATE would apply only one mapping.
  UPDATE runtime.user_setup u SET skills = ARRAY(
    SELECT COALESCE(m.new_key, e.key)
    FROM unnest(u.skills) WITH ORDINALITY AS e (key, position)
    LEFT JOIN skill_key_rename m ON m.user_id = u.user_id AND m.old_key = e.key
    ORDER BY e.position
  )
  WHERE EXISTS (
    SELECT 1 FROM skill_key_rename m WHERE m.user_id = u.user_id AND m.old_key = ANY (u.skills)
  );
  UPDATE runtime.sub_agent a SET skills = (
    SELECT jsonb_agg(COALESCE(m.new_key, e.key) ORDER BY e.position)
    FROM jsonb_array_elements_text(a.skills) WITH ORDINALITY AS e (key, position)
    LEFT JOIN skill_key_rename m ON m.user_id = a.user_id AND m.old_key = e.key
  )
  WHERE EXISTS (
    SELECT 1 FROM skill_key_rename m WHERE m.user_id = a.user_id AND a.skills ? m.old_key
  );
  UPDATE runtime.user_skills s SET key = m.new_key
  FROM skill_key_rename m
  WHERE s.user_id = m.user_id AND s.key = m.old_key;

  ALTER TABLE runtime.user_skills FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_setting FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.user_setup FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.sub_agent FORCE ROW LEVEL SECURITY;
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
    'dev-frontend-design',
    'web-reach',
    'test-builders',
    'adapters-for-unowned-classes',
    'composite-services',
    'decorators',
    'composition-root',
    'fakes',
    'strategy',
    'resilience',
    'repository-and-unit-of-work',
    'idempotency-and-outbox',
    'expand-contract-migrations',
    'optimistic-concurrency',
    'caching-strategy',
    'state-machines',
    'value-objects',
    'module-boundaries',
    'api-compatibility',
    'observability',
    'architecture-decision-records'
  ))
);
