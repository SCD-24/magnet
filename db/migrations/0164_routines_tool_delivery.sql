-- Owning component: operational-store (schema tools; in-place update of one seeded row, idempotent).
-- The `routines` tool's create and update actions gain `delivery` (chat, room or runs) and
-- `room_id`. As 0153: the `routines` row then equals the `routines` entry of
-- FIRST_PARTY_TOOL_SEEDS in packages/api-contract/src/first-party-tools.ts. FORCE is lifted for
-- the update, with the system user id set, and the immutability trigger only for the update; both
-- are restored below (one transaction per migration file). No action is added, so no agent
-- definition is backfilled.
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_description constant text := $desc$The platform runs your routines unattended on a cron schedule. Use this tool to set up recurring work; never use crontab or the computer tool for that. Ask the user for their IANA timezone when you do not know it.$desc$;
  new_schema constant jsonb := $json${"allowed_domains":["internal:routines"],"actions":{"list":{"description":"List your routines with their schedule, prompt and next fire time.","destination":"internal:routines","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"create":{"description":"Create a routine that runs a prompt on a cron schedule.","destination":"internal:routines","input_schema":{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":120},"cron":{"type":"string","description":"Five-field cron expression, for example 0 9 * * 1-5."},"timezone":{"type":"string","description":"IANA timezone name, for example Europe/Berlin. Ask the user when unknown."},"prompt":{"type":"string","minLength":1,"maxLength":16384,"description":"The instruction the agent receives each time the routine fires."},"enabled":{"type":"boolean","description":"Start enabled. Default true."},"delivery":{"type":"string","enum":["chat","room","runs"],"description":"Where each run's result is posted: chat (your chat with the user, the default), room (a room you are in; set room_id) or runs (run history only)."},"room_id":{"type":"string","minLength":1,"description":"Id of the room to post results in. Required when delivery is room."}},"required":["name","cron","timezone","prompt"],"additionalProperties":false}},"update":{"description":"Change the name, schedule, timezone, prompt or delivery of one of your routines.","destination":"internal:routines","input_schema":{"type":"object","properties":{"routine_id":{"type":"string","description":"Id of one of your routines."},"name":{"type":"string","minLength":1,"maxLength":120},"cron":{"type":"string","description":"Five-field cron expression, for example 0 9 * * 1-5."},"timezone":{"type":"string","description":"IANA timezone name, for example Europe/Berlin. Ask the user when unknown."},"prompt":{"type":"string","minLength":1,"maxLength":16384,"description":"The instruction the agent receives each time the routine fires."},"delivery":{"type":"string","enum":["chat","room","runs"],"description":"Where each run's result is posted: chat (your chat with the user, the default), room (a room you are in; set room_id) or runs (run history only)."},"room_id":{"type":"string","minLength":1,"description":"Id of the room to post results in. Required when delivery is room."}},"required":["routine_id"],"additionalProperties":false,"minProperties":2}},"pause":{"description":"Pause one of your routines so it stops firing.","destination":"internal:routines","input_schema":{"type":"object","properties":{"routine_id":{"type":"string","description":"Id of one of your routines."}},"required":["routine_id"],"additionalProperties":false}},"resume":{"description":"Resume one of your paused routines.","destination":"internal:routines","input_schema":{"type":"object","properties":{"routine_id":{"type":"string","description":"Id of one of your routines."}},"required":["routine_id"],"additionalProperties":false}},"delete":{"description":"Delete one of your routines.","destination":"internal:routines","input_schema":{"type":"object","properties":{"routine_id":{"type":"string","description":"Id of one of your routines."}},"required":["routine_id"],"additionalProperties":false}}}}$json$::jsonb;
  new_risk constant jsonb := $json${"list":"read","create":"write-reversible","update":"write-reversible","pause":"write-reversible","resume":"write-reversible","delete":"write-irreversible"}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'routines' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema
        OR v.description IS DISTINCT FROM new_description
        OR v.risk_classes IS DISTINCT FROM new_risk)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = new_schema, description = new_description, risk_classes = new_risk
    WHERE v.tool_id = 'routines' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema
        OR v.description IS DISTINCT FROM new_description
        OR v.risk_classes IS DISTINCT FROM new_risk);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
