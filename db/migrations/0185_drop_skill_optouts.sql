-- Owning component: operational-store (drops runtime.agent_skill_optouts with its two mirror
-- triggers and their function; idempotent).
-- runtime.skill_setting (0175) holds every per-agent skill setting: 0175 copied each opt-out as an
-- enabled=false agent row and mirrored every later opt-out insert and delete. Nothing reads or
-- writes runtime.agent_skill_optouts, so the table goes, with its policy, grants and the triggers
-- skill_optout_mirror_insert and skill_optout_mirror_delete, and then the trigger function
-- runtime.mirror_skill_optout(). No row is copied and no key is renamed: this migration reads the
-- one table it drops and touches no other table, constraint, role or grant. A rerun is a no-op.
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
