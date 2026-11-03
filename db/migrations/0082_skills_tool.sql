-- Owning component: operational-store (schemas tools and runtime; additive, idempotent).
-- Adds `skills` as the sixth first-party tool (read-only: loads one skill's instructions):
-- 1. Seeds it as a global catalogue row and approved version 1, as 0070 does for `routines`.
--    The row equals the `skills` entry of FIRST_PARTY_TOOL_SEEDS in
--    packages/api-contract/src/first-party-tools.ts. Existing agents are not backfilled.
--    Grants for it pass the policy.registry_tool_visible fallback of 0064 once the row exists.
-- 2. Widens the tool_id CHECK of runtime.user_tool_defaults to name 'skills'.

-- 1. Seed. See 0056 for why the system user id is set and why the immutability trigger is lifted.
-- 0056's section 2 policies admit no NULL-owner INSERT on tools.tool, and the migrator is subject to
-- FORCE ROW LEVEL SECURITY, so as in 0050 FORCE is lifted for the seed and restored in this same
-- transaction (one transaction per migration file).
ALTER TABLE tools.tool NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);
DROP TABLE IF EXISTS pg_temp.first_party_seed;
CREATE TEMP TABLE first_party_seed (
  tool_id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL,
  schema jsonb NOT NULL,
  risk_classes jsonb NOT NULL
);
INSERT INTO pg_temp.first_party_seed (tool_id, name, description, schema, risk_classes) VALUES
  (
    'skills',
    'skills',
    'Load the full instructions of one of your skills by its key. Your skills are listed in your environment.',
    $json${"allowed_domains":["internal:skills"],"actions":{"read":{"description":"Load the full instructions of one of your skills by its key.","destination":"internal:skills","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$","description":"Key of one of your skills."}},"required":["name"],"additionalProperties":false}}}}$json$::jsonb,
    '{"read":"read"}'::jsonb
  );


INSERT INTO tools.tool (id, owner_id, kind, name)
SELECT s.tool_id, NULL, 'builtin', s.name
FROM pg_temp.first_party_seed s
WHERE NOT EXISTS (SELECT 1 FROM tools.tool t WHERE t.id = s.tool_id)
ON CONFLICT (id) DO NOTHING;

UPDATE tools.tool t SET kind = 'builtin', name = s.name
FROM pg_temp.first_party_seed s
WHERE t.id = s.tool_id AND t.owner_id IS NULL
  AND (t.kind IS DISTINCT FROM 'builtin' OR t.name IS DISTINCT FROM s.name);

INSERT INTO tools.tool_version
  (tool_id, version, user_id, schema, risk_classes, description, lint_status, redteam_status, status)
SELECT s.tool_id, 1, NULL, s.schema, s.risk_classes, s.description, 'passed', 'passed', 'approved'
FROM pg_temp.first_party_seed s
WHERE EXISTS (SELECT 1 FROM tools.tool t WHERE t.id = s.tool_id AND t.owner_id IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM tools.tool_version v WHERE v.tool_id = s.tool_id AND v.version = 1
  )
ON CONFLICT (tool_id, version) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    JOIN pg_temp.first_party_seed s ON s.tool_id = v.tool_id
    WHERE v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM s.schema
        OR v.risk_classes IS DISTINCT FROM s.risk_classes
        OR v.description IS DISTINCT FROM s.description)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = s.schema, risk_classes = s.risk_classes, description = s.description
    FROM pg_temp.first_party_seed s
    WHERE v.tool_id = s.tool_id AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM s.schema
        OR v.risk_classes IS DISTINCT FROM s.risk_classes
        OR v.description IS DISTINCT FROM s.description);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

UPDATE tools.tool_version v
SET status = 'approved', lint_status = 'passed', redteam_status = 'passed'
FROM pg_temp.first_party_seed s
WHERE v.tool_id = s.tool_id AND v.version = 1 AND v.user_id IS NULL
  AND (v.status IS DISTINCT FROM 'approved'
    OR v.lint_status IS DISTINCT FROM 'passed'
    OR v.redteam_status IS DISTINCT FROM 'passed');

DROP TABLE pg_temp.first_party_seed;
ALTER TABLE tools.tool FORCE ROW LEVEL SECURITY;
ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);

-- 2. user_tool_defaults CHECK. The constraint is unnamed in 0079, so Postgres named it
--    user_tool_defaults_tool_id_check; drop and re-add it with the wider list.
ALTER TABLE runtime.user_tool_defaults DROP CONSTRAINT IF EXISTS user_tool_defaults_tool_id_check;
ALTER TABLE runtime.user_tool_defaults ADD CONSTRAINT user_tool_defaults_tool_id_check
  CHECK (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills'));
