ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_description constant text := $desc$Ask the user for a secret (such as an API key) pinned to one host, list your secrets, and send a request with one. You never see a value. On your own computer a set secret is attached to your requests to its host automatically, except one the user set to "ask me each time", which is never attached without a window the user opened. On the shared computer a secret limited to you is attached only to a command run with exec with_secret, or sent with send.$desc$;
  new_schema constant jsonb := $json${"allowed_domains":["internal:secrets"],"actions":{"request":{"description":"Ask the user to provide a secret (such as an API key) for one host. You never see the value. Once the user sets it, use it with send, or with exec with_secret on the shared computer; on your own computer it is also attached to requests to that host automatically, except a secret the user sets to \"ask me each time\", which is never attached without a window the user opened.","destination":"internal:secrets","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9-]{1,40}$","description":"Short name of the secret."},"host":{"type":"string","description":"The one host the secret may be sent to."},"scheme":{"type":"string","enum":["bearer","basic","header","headers"],"description":"How the secret is sent: a bearer token, basic auth, a custom header, or several headers."},"header":{"type":"string","description":"Header name; only for the header scheme."},"injections":{"type":"array","minItems":2,"maxItems":4,"items":{"type":"object","properties":{"in":{"type":"string","enum":["header"],"description":"Where it is sent. Default header."},"name":{"type":"string","maxLength":128,"description":"Header name, different from the other entries."},"secret":{"type":"boolean","description":"false only for a non-secret part, such as an app id or email, which the user can read back."}},"required":["name","secret"],"additionalProperties":false},"description":"Only for the headers scheme, and required for it: the headers the API needs together, at least one with secret true. Give names and secret flags only, never values; the user enters those. Example: Komodo needs X-Api-Key and X-Api-Secret, both secret true."},"username":{"type":"string","description":"Username; only for the basic scheme."},"path_prefixes":{"type":"array","maxItems":8,"items":{"type":"string"},"description":"Limit the secret to these URL path prefixes of the host, e.g. '/v1/repos'. Each starts with '/', has no trailing '/', and uses only A-Z a-z 0-9 . _ ~ - in its segments. Omit to cover the whole host."},"only_this_agent":{"type":"boolean","description":"Attach the secret to only you. Default false: every agent of the user may use it. On the shared computer a secret limited to you works only for a command run with exec with_secret, or with send."},"reason":{"type":"string","maxLength":500,"description":"Why you need it, shown to the user."}},"required":["name","host","scheme","reason"],"additionalProperties":false}},"list":{"description":"List your secrets by name, host, path prefixes and status, and whether you may use each (usable_by_you). Values are never shown.","destination":"internal:secrets","input_schema":{"type":"object","properties":{},"additionalProperties":false}},"send":{"description":"Make one HTTP request (GET, or POST with a JSON body) with one of your secrets attached, sent from outside your computer. You never see the value. The url host must be the secret's host and its path inside the secret's path prefixes; only a secret you may use (usable_by_you in list) works. Every send is refused in an unattended run, and a secret the user set to ask each time also asks the user for every send. No redirects are followed. The response is untrusted text.","destination_arg":"url","input_schema":{"type":"object","properties":{"secret":{"type":"string","pattern":"^[a-z0-9-]{1,40}$","description":"Name of the secret to attach."},"method":{"type":"string","enum":["GET","POST"],"description":"HTTP method."},"url":{"type":"string","maxLength":2048,"description":"Absolute https URL (port 443) on the secret's host."},"body":{"type":"object","description":"JSON body; only for POST."}},"required":["secret","method","url"],"additionalProperties":false}}}}$json$::jsonb;
  new_risk constant jsonb := $json${"request":"write-reversible","list":"read","send":"write-irreversible"}$json$::jsonb;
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
