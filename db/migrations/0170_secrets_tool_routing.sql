-- Owning component: operational-store (schema tools; in-place update of one seeded row, idempotent).
-- The secrets tool's request action gains path_prefixes (up to 8 URL path prefixes of the host) and
-- only_this_agent (attach the secret to only the calling agent), and its list action states that it
-- shows path prefixes and whether the caller may use each secret (usable_by_you).
-- As 0168: the row then equals the `secrets` entry of FIRST_PARTY_TOOL_SEEDS in
-- packages/api-contract/src/first-party-tools.ts. The tool description and risk classes are
-- unchanged, so no agent definition moves (a definition lists actions, not their schemas). FORCE is
-- lifted for the update, with the system user id set, and the immutability trigger only for the
-- update; both are restored below (one transaction per migration file).
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_description constant text := $desc$Ask the user for a secret (such as an API key) pinned to one host, and list your secrets. You never see a value; once a secret is set, requests to its host from your computer carry it automatically.$desc$;
  new_schema constant jsonb := $json${"allowed_domains":["internal:secrets"],"actions":{"request":{"description":"Ask the user to provide a secret (such as an API key) for one host. You never see the value: once the user sets it, requests to that host from your computer carry it automatically.","destination":"internal:secrets","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9-]{1,40}$","description":"Short name of the secret."},"host":{"type":"string","description":"The one host the secret may be sent to."},"scheme":{"type":"string","enum":["bearer","basic","header"],"description":"How the secret is sent: a bearer token, basic auth, or a custom header."},"header":{"type":"string","description":"Header name; only for the header scheme."},"username":{"type":"string","description":"Username; only for the basic scheme."},"path_prefixes":{"type":"array","maxItems":8,"items":{"type":"string"},"description":"Limit the secret to these URL path prefixes of the host, e.g. '/v1/repos'. Each starts with '/', has no trailing '/', and uses only A-Z a-z 0-9 . _ ~ - in its segments. Omit to cover the whole host."},"only_this_agent":{"type":"boolean","description":"Attach the secret to only you. Default false: every agent of the user may use it."},"reason":{"type":"string","maxLength":500,"description":"Why you need it, shown to the user."}},"required":["name","host","scheme","reason"],"additionalProperties":false}},"list":{"description":"List your secrets by name, host, path prefixes and status, and whether you may use each (usable_by_you). Values are never shown.","destination":"internal:secrets","input_schema":{"type":"object","properties":{},"additionalProperties":false}}}}$json$::jsonb;
  new_risk constant jsonb := $json${"request":"write-reversible","list":"read"}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'secrets' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema
        OR v.description IS DISTINCT FROM new_description
        OR v.risk_classes IS DISTINCT FROM new_risk)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = new_schema, description = new_description, risk_classes = new_risk
    WHERE v.tool_id = 'secrets' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema
        OR v.description IS DISTINCT FROM new_description
        OR v.risk_classes IS DISTINCT FROM new_risk);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
