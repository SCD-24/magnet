-- Owning component: operational-store (built-in skill keys; additive, idempotent).
-- runtime.user_skills.builtin must equal "key is a built-in skill key". The five keys
-- ('install-non-debian-app', 'share-screenshot-or-file', 'web-research', 'report-from-files',
-- 'check-before-done') are the single list; BUILTIN_SKILL_KEYS in
-- packages/api-contract/src/skills.ts must match it. 0081 declared the CHECK unnamed with three
-- keys; this replaces it with the named constraint user_skills_builtin_keys. A rerun is a no-op.
-- The two new keys were valid custom keys before: a builtin=false row with either key is renamed to
-- <key>-custom (with its skill_version, agent_skill_optouts and skill_proposal rows), or the
-- constraint could not be added. As in 0126, FORCE RLS is lifted only for the rename (the migrator
-- has no app.user_id) and restored in this same transaction.
DO $$
DECLARE
  old_name text;
BEGIN
  ALTER TABLE runtime.user_skills NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.agent_skill_optouts NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal NO FORCE ROW LEVEL SECURITY;

  -- Dependent rows first: they are matched through the custom user_skills row, renamed last.
  UPDATE runtime.skill_version v SET key = v.key || '-custom'
  FROM runtime.user_skills s
  WHERE s.user_id = v.user_id AND s.key = v.key AND NOT s.builtin
    AND s.key IN ('report-from-files', 'check-before-done');
  UPDATE runtime.agent_skill_optouts o SET skill_key = o.skill_key || '-custom'
  FROM runtime.user_skills s
  WHERE s.user_id = o.user_id AND s.key = o.skill_key AND NOT s.builtin
    AND s.key IN ('report-from-files', 'check-before-done');
  UPDATE runtime.skill_proposal p SET key = p.key || '-custom'
  FROM runtime.user_skills s
  WHERE s.user_id = p.user_id AND s.key = p.key AND NOT s.builtin
    AND s.key IN ('report-from-files', 'check-before-done');
  UPDATE runtime.user_skills SET key = key || '-custom'
  WHERE NOT builtin AND key IN ('report-from-files', 'check-before-done');

  ALTER TABLE runtime.user_skills FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.agent_skill_optouts FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal FORCE ROW LEVEL SECURITY;

  IF EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = cls.relnamespace
    WHERE ns.nspname = 'runtime' AND cls.relname = 'user_skills'
      AND con.conname = 'user_skills_builtin_keys'
  ) THEN
    RETURN;
  END IF;

  FOR old_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = cls.relnamespace
    WHERE ns.nspname = 'runtime' AND cls.relname = 'user_skills'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%builtin = (key%'
  LOOP
    EXECUTE format('ALTER TABLE runtime.user_skills DROP CONSTRAINT IF EXISTS %I', old_name);
  END LOOP;

  ALTER TABLE runtime.user_skills ADD CONSTRAINT user_skills_builtin_keys CHECK (
    builtin = (key IN (
      'install-non-debian-app',
      'share-screenshot-or-file',
      'web-research',
      'report-from-files',
      'check-before-done'
    ))
  );
END
$$;
