-- Owning component: operational-store (skill description cap, and an in-place update of the seeded
-- skills@1 row; additive, idempotent).
-- Raises the cap on runtime.user_skills.description and runtime.skill_proposal.description from 300
-- to 500. The number mirrors SKILL_DESCRIPTION_MAX in packages/api-contract/src/skills.ts.
-- The checks are those 0081 and 0127 declared inline, which Postgres names
-- user_skills_description_check and skill_proposal_description_check. They are replaced by name, so
-- the change applies on a fresh and on an existing database. A rerun is a no-op.
-- 1. The two checks.
ALTER TABLE runtime.user_skills DROP CONSTRAINT IF EXISTS user_skills_description_check;
ALTER TABLE runtime.user_skills ADD CONSTRAINT user_skills_description_check
  CHECK (char_length(description) BETWEEN 1 AND 500);
ALTER TABLE runtime.skill_proposal DROP CONSTRAINT IF EXISTS skill_proposal_description_check;
ALTER TABLE runtime.skill_proposal ADD CONSTRAINT skill_proposal_description_check
  CHECK (char_length(description) BETWEEN 1 AND 500);

-- 2. As 0157: the skills@1 row then equals its entry of FIRST_PARTY_TOOL_SEEDS (propose accepts a
-- description of up to 500). FORCE is lifted for the update, with the system user id set, and the
-- immutability trigger only for the update; both are restored below.
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  skills_description constant text := $desc$Load the full instructions of one of your skills by its key (read), or draft a new skill or a change to one for the user to review (propose). Your skills are listed in your environment.$desc$;
  skills_schema constant jsonb := $json${"allowed_domains":["internal:skills"],"actions":{"read":{"description":"Load the full instructions of one of your skills by its key.","destination":"internal:skills","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$","description":"Key of one of your skills."}},"required":["name"],"additionalProperties":false}},"propose":{"description":"Draft a new skill, or a change to one of yours (kind update), for the user to review; nothing changes until they accept. Call it before your final reply when the user corrected how you work or you found a procedure worth repeating. Only in a task the user gave you directly.","destination":"internal:skills","input_schema":{"type":"object","properties":{"key":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$","description":"Key of the skill: a new key for kind new, the key of an existing skill for kind update."},"name":{"type":"string","minLength":1,"maxLength":64,"description":"Short name of the skill."},"description":{"type":"string","minLength":1,"maxLength":500,"description":"One sentence on when to use the skill."},"instructions":{"type":"string","minLength":1,"maxLength":16000,"description":"The full instructions of the skill."},"kind":{"type":"string","enum":["new","update"],"description":"new for a new skill, update for a change to an existing one."}},"required":["key","name","description","instructions","kind"],"additionalProperties":false}}}}$json$::jsonb;
  skills_risk constant jsonb := $json${"read":"read","propose":"write-reversible"}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'skills' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM skills_schema
        OR v.description IS DISTINCT FROM skills_description
        OR v.risk_classes IS DISTINCT FROM skills_risk)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = skills_schema, description = skills_description, risk_classes = skills_risk
    WHERE v.tool_id = 'skills' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM skills_schema
        OR v.description IS DISTINCT FROM skills_description
        OR v.risk_classes IS DISTINCT FROM skills_risk);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
