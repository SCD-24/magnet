ALTER TABLE computer.vm ADD COLUMN IF NOT EXISTS root_tainted boolean NOT NULL DEFAULT false;

UPDATE computer.vm v
   SET root_tainted = true
 WHERE v.kind = 'shared'
   AND NOT v.root_tainted
   AND EXISTS (SELECT 1 FROM computer.agent_settings s
                WHERE s.user_id = v.user_id AND NOT s.isolated AND s.root_enabled);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT SELECT (root_tainted) ON computer.vm TO policy_owner;
  END IF;
END
$$;
