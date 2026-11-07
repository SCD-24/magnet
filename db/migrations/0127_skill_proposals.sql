-- Owning component: operational-store (per-user skill proposals; additive, idempotent).
-- An agent drafts a new skill, or a change to one of the user's skills, as a pending proposal the
-- user accepts or rejects. Nothing in runtime.user_skills changes until the user accepts.
-- 1. runtime.skill_proposal with RLS, as 0081. Platform API (platform_api_skills) reads the rows
--    and sets status and decided_at; the agent worker (agent_worker_skills) reads them and files new
--    ones only through runtime.file_skill_proposal, never by INSERT.
-- 2. runtime.user_skills.scope_agent_id: NULL means all of the user's agents, set means only that
--    agent.
-- 3. runtime.file_skill_proposal (SECURITY DEFINER, as brain.list_enabled_users in 0115): at most 3
--    pending proposals per agent and at most 16000 instruction characters.
-- 4. The skills@1 seed gains the write-reversible action propose, in place as 0106. The row must
--    equal the `skills` entry of FIRST_PARTY_TOOL_SEEDS in packages/api-contract/src/first-party-tools.ts.
--    'skills' is already in every first-party list since 0083. propose stays out of the always-ask
--    default rules: a proposal changes nothing until the user accepts it.

-- 1. Table.
CREATE TABLE IF NOT EXISTS runtime.skill_proposal (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  task_id public.ulid NOT NULL,
  key text NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  kind text NOT NULL CHECK (kind IN ('new', 'update')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 300),
  instructions text NOT NULL CHECK (char_length(instructions) BETWEEN 1 AND 16000),
  -- sha256 hex of the approved instructions the draft was based on, for kind 'update'.
  base_hash text CHECK (base_hash ~ '^[0-9a-f]{64}$'),
  from_outside_content boolean NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);

-- The per-agent cap counts pending rows.
CREATE INDEX IF NOT EXISTS skill_proposal_pending_idx
  ON runtime.skill_proposal (user_id, agent_id) WHERE status = 'pending';

ALTER TABLE runtime.skill_proposal OWNER TO runtime_owner;
ALTER TABLE runtime.skill_proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.skill_proposal FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.skill_proposal;
CREATE POLICY tenant_isolation ON runtime.skill_proposal
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.skill_proposal TO platform_api_skills, agent_worker_skills;
GRANT UPDATE (status, decided_at) ON runtime.skill_proposal TO platform_api_skills;

-- 2. Per-agent scope of a user skill; agent ids are public.ulid as in agent_skill_optouts (0081).
ALTER TABLE runtime.user_skills ADD COLUMN IF NOT EXISTS scope_agent_id public.ulid;

-- 3. Filing function. Runs as runtime_owner; tenant_isolation still binds the row to app.user_id.
--    The advisory lock serialises filings per (user, agent) so the pending count cannot race.
CREATE OR REPLACE FUNCTION runtime.file_skill_proposal(
  p_agent_id public.ulid,
  p_task_id public.ulid,
  p_key text,
  p_kind text,
  p_name text,
  p_description text,
  p_instructions text,
  p_base_hash text,
  p_from_outside boolean
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public
AS $$
DECLARE
  crockford constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_user text := current_setting('app.user_id');
  v_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  -- Bytes 0-5 of a v4 uuid are fully random; two uuids give the 80 random bits of a ULID.
  v_rand bytea := substring(uuid_send(gen_random_uuid()) FROM 1 FOR 5)
    || substring(uuid_send(gen_random_uuid()) FROM 1 FOR 5);
  v_half bigint;
  v_id text := '';
  i int;
BEGIN
  IF char_length(p_instructions) > 16000 THEN
    RAISE EXCEPTION 'proposal_too_large';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('skill_proposal:' || v_user || ':' || p_agent_id, 0));
  IF (SELECT count(*) FROM runtime.skill_proposal
      WHERE user_id = v_user AND agent_id = p_agent_id AND status = 'pending') >= 3 THEN
    RAISE EXCEPTION 'proposal_cap';
  END IF;

  -- ULID: 10 characters of millisecond time, then 16 of randomness (two 40-bit halves).
  FOR i IN 1..10 LOOP
    v_id := substr(crockford, (v_ms % 32)::int + 1, 1) || v_id;
    v_ms := v_ms / 32;
  END LOOP;
  FOR h IN 0..1 LOOP
    v_half := 0;
    FOR i IN 0..4 LOOP
      v_half := v_half * 256 + get_byte(v_rand, h * 5 + i);
    END LOOP;
    FOR i IN REVERSE 7..0 LOOP
      v_id := v_id || substr(crockford, ((v_half >> (i * 5)) & 31)::int + 1, 1);
    END LOOP;
  END LOOP;

  INSERT INTO runtime.skill_proposal (id, user_id, agent_id, task_id, key, kind, name, description,
    instructions, base_hash, from_outside_content)
  VALUES (v_id, v_user, p_agent_id, p_task_id, p_key, p_kind, p_name, p_description,
    p_instructions, p_base_hash, p_from_outside);
  RETURN v_id;
END
$$;
ALTER FUNCTION runtime.file_skill_proposal(public.ulid, public.ulid, text, text, text, text, text, text, boolean)
  OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.file_skill_proposal(public.ulid, public.ulid, text, text, text, text, text, text, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.file_skill_proposal(public.ulid, public.ulid, text, text, text, text, text, text, boolean)
  TO agent_worker_skills;

-- 4. Seed update, as 0106: FORCE is lifted with the system user id set, and the immutability
--    trigger only for the update; both are restored below (one transaction per migration file).
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_schema constant jsonb := $json${"allowed_domains":["internal:skills"],"actions":{"read":{"description":"Load the full instructions of one of your skills by its key.","destination":"internal:skills","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$","description":"Key of one of your skills."}},"required":["name"],"additionalProperties":false}},"propose":{"description":"Propose a new skill, or a change to one of your skills, for the user to review. Nothing changes until the user accepts it.","destination":"internal:skills","input_schema":{"type":"object","properties":{"key":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$","description":"Key of the skill: a new key for kind new, the key of an existing skill for kind update."},"name":{"type":"string","minLength":1,"maxLength":64,"description":"Short name of the skill."},"description":{"type":"string","minLength":1,"maxLength":300,"description":"One sentence on when to use the skill."},"instructions":{"type":"string","minLength":1,"maxLength":16000,"description":"The full instructions of the skill."},"kind":{"type":"string","enum":["new","update"],"description":"new for a new skill, update for a change to an existing one."}},"required":["key","name","description","instructions","kind"],"additionalProperties":false}}}}$json$::jsonb;
  new_risk constant jsonb := $json${"read":"read","propose":"write-reversible"}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'skills' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema OR v.risk_classes IS DISTINCT FROM new_risk)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = new_schema, risk_classes = new_risk
    WHERE v.tool_id = 'skills' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema OR v.risk_classes IS DISTINCT FROM new_risk);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
