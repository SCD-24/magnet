-- Owning component: operational-store (runtime schema; additive and idempotent, one data backfill).
-- Refs #45 (W8, owner answers Q1 = A and Q4 = yes). A secret that lists no agent is used by NO agent.
-- Until now an empty runtime.user_secret.agent_ids meant "every agent". The Guard SQL (secret windows,
-- check_secret), the egress proxy's selector and the TS contract (routeEligible) now read it as
-- "nobody", so this migration must be applied together with that code. Code without this file stops
-- every secret of a user who never ticked an agent; this file without the code leaves those secrets
-- open to the agents it ticked, which is the old rule for a user with one agent.
--
-- 1. The route trigger (0169) no longer treats two secrets that list no agent as a clash: they are
--    inert, as routingConflict in the TS contract says. The one-default-per-host index of 0169 existed
--    only for the "all agents" shape and goes with it. Two secrets still clash when they share a key
--    and list a common agent.
-- 2. Owner answer Q1 (option A): every live secret (pending or set, not revoked) that lists no agent
--    gets every current agent of its owner ticked: agents that are not archived, at most 64 (the limit
--    of user_secret_agent_ids_valid, 0169). An agent already ticked on ANOTHER live secret of the same
--    host with a shared route key is left out: under the old rule that agent was served by the other
--    secret (the attached one beat the all-agents one) and the trigger would refuse the overlap, so
--    leaving it out keeps who is served by which secret exactly as it was. A user with no agent keeps
--    the secret with no agent. Revoked secrets are left alone. A second run finds nothing to change.
-- 3. The Vault host index (`hosts/<host>`, written by the model gateway) stores each route's `agents`,
--    so every host this migration changed must be written again. A migration cannot reach Vault, so it
--    queues each changed host that has a set secret in runtime.user_secret_host_resync. The platform
--    API resync loop (services/platform-api/src/secrets-resync.ts) sends the host's full route list to
--    the gateway with a fresh generation and deletes the row. Until a host is written the proxy sees
--    routes with no agents and serves nobody: it fails closed, it never serves too much. A legacy
--    `{handle}` index document (written before 0169) is the same case and goes through the same queue.
--    The queue holds a user id, a host name and a time: no value, no credential. Row-level security:
--    ENABLE and FORCE, tenant_isolation on user_id = app.user_id for USING and WITH CHECK, as for
--    user_secret_host_generation (0331). Grants (explicit; nothing to PUBLIC): platform_api_secrets
--    gets SELECT and DELETE (the rows are inserted only here). runtime.user_secret_resync_pending
--    lists waiting rows across tenants for the loop, as runtime.task_reconcile_candidates (0317) does:
--    SECURITY DEFINER, owner runtime_owner, EXECUTE for platform_api_secrets only; its read is admitted
--    by the policy resync_read, which holds only while current_user is runtime_owner. A user delete
--    removes the user's queue rows (runtime.purge_user_dev_settings, below).
-- FORCE is lifted on the three tables only for the backfill (the migrator has no app.user_id and would
-- see no rows, as in 0050 and 0333) and restored in this same transaction.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

-- 1. Route trigger: a clash needs a shared key and a common agent. Same lock and error as 0169.
CREATE OR REPLACE FUNCTION runtime.user_secret_route_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, runtime
AS $$
DECLARE
  lock_seed constant bigint := 169;
  v_keys text[];
  v_name text;
BEGIN
  IF NEW.status = 'revoked' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id || '|' || NEW.host, lock_seed));
  v_keys := runtime.user_secret_route_keys(NEW.path_prefixes, NEW.unscoped_default);
  SELECT s.name INTO v_name FROM runtime.user_secret s
  WHERE s.user_id = NEW.user_id AND s.host = NEW.host AND s.status <> 'revoked'
    AND s.id <> NEW.id
    AND runtime.user_secret_route_keys(s.path_prefixes, s.unscoped_default) && v_keys
    AND s.agent_ids && NEW.agent_ids
  ORDER BY s.created_at, s.name
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'user secret route conflict'
      USING ERRCODE = 'unique_violation', DETAIL = v_name,
        CONSTRAINT = 'user_secret_route_conflict', TABLE = 'user_secret', SCHEMA = 'runtime';
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION runtime.user_secret_route_guard() OWNER TO runtime_owner;

DROP INDEX IF EXISTS runtime.user_secret_user_host_legacy;

-- 3a. The queue of hosts whose Vault index must be written again.
CREATE TABLE IF NOT EXISTS runtime.user_secret_host_resync (
  user_id text NOT NULL,
  host text NOT NULL CHECK (char_length(host) BETWEEN 1 AND 253),
  queued_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, host)
);
ALTER TABLE runtime.user_secret_host_resync OWNER TO runtime_owner;
ALTER TABLE runtime.user_secret_host_resync ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_secret_host_resync;
CREATE POLICY tenant_isolation ON runtime.user_secret_host_resync
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS resync_read ON runtime.user_secret_host_resync;
CREATE POLICY resync_read ON runtime.user_secret_host_resync FOR SELECT TO runtime_owner
  USING (current_user = 'runtime_owner');
REVOKE ALL ON runtime.user_secret_host_resync FROM PUBLIC;
GRANT SELECT, DELETE ON runtime.user_secret_host_resync TO platform_api_secrets;

-- 2 and 3b. Q1 option A and the queue of the hosts it changed, in one statement: only a row that was
-- changed is queued.
ALTER TABLE runtime.user_secret NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_secret_host_resync NO FORCE ROW LEVEL SECURITY;

WITH picked AS (
  SELECT t.id,
         coalesce((
           SELECT array_agg(x.aid ORDER BY x.aid)
           FROM (
             SELECT a.id::text AS aid
             FROM registry.agent a
             WHERE a.owner_id::text = t.user_id
               AND a.status IS DISTINCT FROM 'archived'
               AND NOT EXISTS (
                 SELECT 1 FROM runtime.user_secret o
                 WHERE o.user_id = t.user_id AND o.host = t.host AND o.status <> 'revoked'
                   AND o.id <> t.id
                   AND a.id::text = ANY (o.agent_ids)
                   AND runtime.user_secret_route_keys(o.path_prefixes, o.unscoped_default)
                       && runtime.user_secret_route_keys(t.path_prefixes, t.unscoped_default)
               )
             ORDER BY a.id
             LIMIT 64
           ) x
         ), ARRAY[]::text[]) AS ids
  FROM runtime.user_secret t
  WHERE t.status <> 'revoked' AND cardinality(t.agent_ids) = 0
), changed AS (
  UPDATE runtime.user_secret s SET agent_ids = p.ids
  FROM picked p
  WHERE s.id = p.id AND cardinality(p.ids) > 0
  RETURNING s.user_id, s.host, s.status
)
INSERT INTO runtime.user_secret_host_resync (user_id, host)
SELECT DISTINCT c.user_id, c.host FROM changed c WHERE c.status = 'set'
ON CONFLICT DO NOTHING;

ALTER TABLE runtime.user_secret_host_resync FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_secret FORCE ROW LEVEL SECURITY;

-- 3c. The loop's cross-tenant read of the queue.
CREATE OR REPLACE FUNCTION runtime.user_secret_resync_pending(p_limit integer)
RETURNS TABLE (user_id text, host text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
  SELECT r.user_id, r.host FROM runtime.user_secret_host_resync r
  ORDER BY r.queued_at, r.user_id, r.host
  LIMIT least(greatest(coalesce(p_limit, 1), 1), 100)
$$;
ALTER FUNCTION runtime.user_secret_resync_pending(integer) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.user_secret_resync_pending(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.user_secret_resync_pending(integer) TO platform_api_secrets;

-- User delete: the body of 0331 plus the user's queue rows.
CREATE OR REPLACE FUNCTION runtime.purge_user_dev_settings()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_previous text := current_setting('app.user_id', true);
BEGIN
  PERFORM set_config('app.user_id', OLD.id::text, true);
  DELETE FROM runtime.plan WHERE user_id = OLD.id;
  DELETE FROM runtime.sub_agent WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_map WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check_proposal WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_standard WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.work_item WHERE user_id = OLD.id;
  DELETE FROM runtime.thread_state WHERE user_id = OLD.id;
  DELETE FROM runtime.feedback_report WHERE user_id = OLD.id;
  DELETE FROM runtime.room_wake_replayed WHERE user_id = OLD.id;
  DELETE FROM runtime.secret_window WHERE user_id = OLD.id;
  DELETE FROM runtime.secret_exec_end WHERE user_id = OLD.id;
  DELETE FROM runtime.user_secret_host_generation WHERE user_id = OLD.id;
  DELETE FROM runtime.user_secret_host_resync WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.purge_user_dev_settings() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_user_dev_settings() FROM PUBLIC;

-- 4. The seeded `secrets` tool row: the request's only_this_agent text. A secret an agent requests is
-- now attached to that agent only (Q4), so the flag no longer changes anything. Only this one string
-- of the schema moves; the row then equals FIRST_PARTY_TOOL_SEEDS again (as 0323, 0325, 0336). Same
-- steps as 0336: FORCE lifted with the system user id set, the immutability trigger only for the
-- update, both restored. A second run finds the text in place and changes nothing.
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_text constant text := 'No effect, kept for older calls: a secret you request is always attached to you only, and the user can add other agents. On the shared computer it works only for a command run with exec with_secret, or with send.';
  p constant text[] := ARRAY['actions','request','input_schema','properties','only_this_agent','description'];
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'secrets' AND v.version = 1 AND v.user_id IS NULL
      AND v.schema #>> p IS DISTINCT FROM new_text
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = jsonb_set(v.schema, p, to_jsonb(new_text))
    WHERE v.tool_id = 'secrets' AND v.version = 1 AND v.user_id IS NULL
      AND v.schema #>> p IS DISTINCT FROM new_text;
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);

-- 4. The secrets tool text (Refs #45 W8, Q4): a requested secret is ticked to the requesting agent only;
-- only_this_agent has no effect. Same in-place update of the one seeded row as 0336, so the row equals the
-- `secrets` entry of FIRST_PARTY_TOOL_SEEDS (packages/api-contract/src/first-party-tools-secrets.ts).
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_description constant text := $desc$Ask the user for a secret (such as an API key) pinned to one host, list your secrets, and send a request with one. You never see a value. On your own computer a set secret is attached to your requests to its host automatically, except one the user set to "ask me each time", which is never attached without a window the user opened. On the shared computer a secret limited to you is attached only to a command run with exec with_secret, or sent with send.$desc$;
  new_schema constant jsonb := $json${"allowed_domains":["internal:secrets"],"actions":{"request":{"description":"Ask the user to provide a secret (such as an API key) for one host. You never see the value. Once the user sets it, use it with send, or with exec with_secret on the shared computer; on your own computer it is also attached to requests to that host automatically, except a secret the user sets to \"ask me each time\", which is never attached without a window the user opened.","destination":"internal:secrets","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9-]{1,40}$","description":"Short name of the secret."},"host":{"type":"string","description":"The one host the secret may be sent to."},"scheme":{"type":"string","enum":["bearer","basic","header","headers"],"description":"How the secret is sent: a bearer token, basic auth, a custom header, or several headers."},"header":{"type":"string","description":"Header name; only for the header scheme."},"injections":{"type":"array","minItems":2,"maxItems":4,"items":{"type":"object","properties":{"in":{"type":"string","enum":["header"],"description":"Where it is sent. Default header."},"name":{"type":"string","maxLength":128,"description":"Header name, different from the other entries."},"secret":{"type":"boolean","description":"false only for a non-secret part, such as an app id or email, which the user can read back."}},"required":["name","secret"],"additionalProperties":false},"description":"Only for the headers scheme, and required for it: the headers the API needs together, at least one with secret true. Give names and secret flags only, never values; the user enters those. Example: Komodo needs X-Api-Key and X-Api-Secret, both secret true."},"username":{"type":"string","description":"Username; only for the basic scheme."},"path_prefixes":{"type":"array","maxItems":8,"items":{"type":"string"},"description":"Limit the secret to these URL path prefixes of the host, e.g. '/v1/repos'. Each starts with '/', has no trailing '/', and uses only A-Z a-z 0-9 . _ ~ - in its segments. Omit to cover the whole host."},"only_this_agent":{"type":"boolean","description":"No effect, kept for older calls: a secret you request is always attached to you only, and the user can add other agents. On the shared computer it works only for a command run with exec with_secret, or with send."},"reason":{"type":"string","maxLength":500,"description":"Why you need it, shown to the user."}},"required":["name","host","scheme","reason"],"additionalProperties":false}},"list":{"description":"List your secrets by name, host, path prefixes and status, and whether you may use each (usable_by_you). Values are never shown.","destination":"internal:secrets","input_schema":{"type":"object","properties":{},"additionalProperties":false}},"send":{"description":"Make one HTTP request (GET, or POST with a JSON body) with one of your secrets attached, sent from outside your computer. You never see the value. The url host must be the secret's host and its path inside the secret's path prefixes; only a secret you may use (usable_by_you in list) works. Every send is refused in an unattended run, and a secret the user set to ask each time also asks the user for every send. No redirects are followed. The response is untrusted text.","destination_arg":"url","input_schema":{"type":"object","properties":{"secret":{"type":"string","pattern":"^[a-z0-9-]{1,40}$","description":"Name of the secret to attach."},"method":{"type":"string","enum":["GET","POST"],"description":"HTTP method."},"url":{"type":"string","maxLength":2048,"description":"Absolute https URL (port 443) on the secret's host."},"body":{"type":"object","description":"JSON body; only for POST."}},"required":["secret","method","url"],"additionalProperties":false}}}}$json$::jsonb;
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
