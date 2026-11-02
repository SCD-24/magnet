-- Owning component: operational-store (schema tools; in-place update of one seeded row, idempotent).
-- `computer` gains action `install_packages` (input: packages, 1..10 Debian package names, unique):
-- the VM installs them with apt after the user approves; its risk class is write-irreversible. The
-- row then equals the `computer` entry of FIRST_PARTY_TOOL_SEEDS in
-- packages/api-contract/src/first-party-tools.ts. As 0073 does for `computer`, the immutability
-- trigger is lifted only for this update and restored in the same transaction (one transaction per
-- migration file); unlike 0073, risk_classes changes too. As in 0066 and 0073, the migrator is
-- subject to FORCE ROW LEVEL SECURITY, so FORCE is lifted for the update, with the system user id
-- set, and restored below.
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_description constant text := $desc$You have your own Linux desktop VM. Prefer exec and ui_tree to act and read state; use screenshot to see the screen or verify an outcome. Use move, click, type, key and scroll only when exec cannot do it. Use ui_tree first and click at the center of an element's bounds; take screenshots only to verify visually. ui_tree returns a compact flat numbered list: [n] role "name" = value {states} @x,y,w,h.$desc$;
  new_schema constant jsonb := $json${"allowed_domains":["internal:computer"],"actions":{"move":{"description":"Move the mouse pointer to screen coordinates.","destination":"internal:computer","input_schema":{"type":"object","properties":{"x":{"type":"integer","description":"Horizontal pixel position."},"y":{"type":"integer","description":"Vertical pixel position."}},"required":["x","y"],"additionalProperties":false}},"click":{"description":"Click a mouse button, optionally at screen coordinates x,y (both required together). Prefer this over move+click.","destination":"internal:computer","input_schema":{"type":"object","properties":{"button":{"type":"string","description":"Mouse button: 1 left, 2 middle, 3 right."},"x":{"type":"integer","description":"Horizontal pixel position; give with y."},"y":{"type":"integer","description":"Vertical pixel position; give with x."}},"required":["button"],"additionalProperties":false}},"type":{"description":"Type text into the focused window.","destination":"internal:computer","input_schema":{"type":"object","properties":{"text":{"type":"string","description":"The text to type."}},"required":["text"],"additionalProperties":false}},"key":{"description":"Press a key or key combination.","destination":"internal:computer","input_schema":{"type":"object","properties":{"combo":{"type":"string","description":"Key combination, for example ctrl+l."}},"required":["combo"],"additionalProperties":false}},"scroll":{"description":"Scroll at the current pointer position.","destination":"internal:computer","input_schema":{"type":"object","properties":{"direction":{"type":"string","description":"One of up, down, left, right."}},"required":["direction"],"additionalProperties":false}},"exec":{"description":"Run a shell command in the VM and return its output.","destination":"internal:computer","input_schema":{"type":"object","properties":{"command":{"type":"string","description":"The shell command to run."},"timeout_s":{"type":"integer","description":"Seconds to wait before the command is stopped."}},"required":["command","timeout_s"],"additionalProperties":false}},"ui_tree":{"description":"Return the accessibility tree of the current desktop.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"screenshot":{"description":"Capture the screen as an image.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"install_packages":{"description":"Install Debian packages (apt) in your VM. Ask the user first; every install needs their approval. Only what the task needs.","destination":"internal:computer","input_schema":{"type":"object","properties":{"packages":{"type":"array","items":{"type":"string","pattern":"^[a-z0-9][a-z0-9+.-]{1,62}$"},"minItems":1,"maxItems":10,"uniqueItems":true,"description":"Debian package names to install, in order."}},"required":["packages"],"additionalProperties":false}}}}$json$::jsonb;
  new_risk constant jsonb := $json${"move":"write-reversible","click":"write-reversible","type":"write-reversible","key":"write-reversible","scroll":"write-reversible","exec":"write-reversible","ui_tree":"read","screenshot":"read","install_packages":"write-irreversible"}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'computer' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema OR v.description IS DISTINCT FROM new_description
        OR v.risk_classes IS DISTINCT FROM new_risk)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = new_schema, risk_classes = new_risk, description = new_description
    WHERE v.tool_id = 'computer' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema OR v.description IS DISTINCT FROM new_description
        OR v.risk_classes IS DISTINCT FROM new_risk);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
