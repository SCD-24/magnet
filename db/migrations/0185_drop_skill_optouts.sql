DO $$
DECLARE
  optouts bigint;
BEGIN
  IF to_regclass('runtime.agent_skill_optouts') IS NOT NULL THEN
    -- The migrator has no app.user_id, so FORCE RLS is lifted to count the rows. Only this table,
    -- which is dropped in this same transaction.
    ALTER TABLE runtime.agent_skill_optouts NO FORCE ROW LEVEL SECURITY;
    SELECT count(*) INTO optouts FROM runtime.agent_skill_optouts;
    RAISE NOTICE '0185: dropping runtime.agent_skill_optouts with % rows; every opt-out is already a runtime.skill_setting row since 0175', optouts;
  END IF;
END
$$;

DROP TABLE IF EXISTS runtime.agent_skill_optouts;

DROP FUNCTION IF EXISTS runtime.mirror_skill_optout();
