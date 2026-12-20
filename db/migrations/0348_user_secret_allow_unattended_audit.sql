-- Owning component: operational-store and event-log (runtime schema; additive and idempotent).
-- Refs #198. The owner's switch `runtime.user_secret.allow_unattended` (0345) lets routines use one
-- secret with `computer@1:exec` `with_secret`. Turning it on is the act that grants that risk, so
-- the change is audited: one event, in the same transaction as the change, for every writer.
-- 1. runtime.user_secret_unattended_audit(): a trigger function, SECURITY DEFINER, owned by
--    runtime_owner (the pattern of 0010, 0014, 0016 and 0028; runtime_owner already holds INSERT on
--    event_log.event since 0051), with a fixed search_path and EXECUTE revoked from PUBLIC. It
--    appends exactly one event type, `policy.secret_allow_unattended_changed`, trust system, source
--    operational-store, payload {name, host, from, to, changed_by}: the secret's name and host,
--    the boolean before and after, and the tenant the change was made in (app.user_id, which the
--    insert policy below requires to be the row's own user_id). The payload never holds a secret
--    value, a token or a header. user_id of the event is the row's own user_id.
--    Why a trigger and not a grant: platform_api_secrets, which writes the switch, gets NO grant on
--    the event log, so it still cannot insert or read an event, and a flip cannot happen without
--    its audit row, whichever service or tool writes it.
-- 2. Triggers on runtime.user_secret:
--    - AFTER UPDATE OF allow_unattended ... WHEN (OLD IS DISTINCT FROM NEW): a repeat write of the
--      stored value appends nothing.
--    - AFTER INSERT ... WHEN (NEW.allow_unattended): a row created with the switch already on
--      (platform_api_secrets holds table-level INSERT, 0086, and insertSecretRequest never sets
--      the column) is a flip from false to true and is audited the same way. A row created with the
--      switch off appends nothing.
--    The event's user_id is the row's own, and the tenant policy of event_log.event admits an
--    insert only when it equals app.user_id. A write that could reach another tenant's row (none
--    does today: user_secret is FORCE RLS on app.user_id) would therefore fail with the audit row
--    unwritten, rather than leave a flip unaudited.
-- 3. runtime_owner_insert_types (RESTRICTIVE, 0262) is re-created from its newest definition with
--    every branch kept and one branch added: this type, trust system, source operational-store, so
--    that runtime_owner (inside the function) can append nothing else.
-- 4. Hidden from subscribers. scheduler_subscriber_read (0342) is a deny-list that hides every
--    `policy.%` type from triggers, and runtime_subscriber_read (0342) is an allow-list that does not
--    list the type. A `secret.`-prefixed type would be readable by the scheduler, so the type is
--    `policy.`-prefixed and neither policy needs to change.
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits, and CREATE TRIGGER a SHARE ROW EXCLUSIVE lock on runtime.user_secret; lock_timeout
-- bounds the wait (on a timeout the transaction rolls back and the next migrate run retries the file).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

-- 1. The audit function.
CREATE OR REPLACE FUNCTION runtime.user_secret_unattended_audit()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $fn$
DECLARE
  v_from boolean;
BEGIN
  v_from := CASE TG_OP WHEN 'UPDATE' THEN OLD.allow_unattended ELSE false END;
  IF NEW.allow_unattended IS NOT DISTINCT FROM v_from THEN
    RETURN NULL;
  END IF;
  INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
    source, trust)
  VALUES (runtime.plan_new_id(), NULL, NULL, 'policy.secret_allow_unattended_changed',
    jsonb_build_object(
      'name', NEW.name,
      'host', NEW.host,
      'from', v_from,
      'to', NEW.allow_unattended,
      'changed_by', NULLIF(pg_catalog.current_setting('app.user_id', true), '')),
    pg_catalog.now(), NEW.user_id, 'operational-store', 'system');
  RETURN NULL;
END
$fn$;
ALTER FUNCTION runtime.user_secret_unattended_audit() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.user_secret_unattended_audit() FROM PUBLIC;

-- 2. The triggers.
DROP TRIGGER IF EXISTS user_secret_unattended_audit ON runtime.user_secret;
CREATE TRIGGER user_secret_unattended_audit
  AFTER UPDATE OF allow_unattended ON runtime.user_secret
  FOR EACH ROW WHEN (OLD.allow_unattended IS DISTINCT FROM NEW.allow_unattended)
  EXECUTE FUNCTION runtime.user_secret_unattended_audit();

DROP TRIGGER IF EXISTS user_secret_unattended_audit_insert ON runtime.user_secret;
CREATE TRIGGER user_secret_unattended_audit_insert
  AFTER INSERT ON runtime.user_secret
  FOR EACH ROW WHEN (NEW.allow_unattended)
  EXECUTE FUNCTION runtime.user_secret_unattended_audit();

-- 3. What runtime_owner may append: the two types of 0262 and this one.
DROP POLICY IF EXISTS runtime_owner_insert_types ON event_log.event;
CREATE POLICY runtime_owner_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_owner
  WITH CHECK (
    current_user <> 'runtime_owner'
    OR (type = 'work_item.transitioned' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'room.deleted' AND trust = 'system' AND source = 'platform-api')
    OR (type = 'policy.secret_allow_unattended_changed' AND trust = 'system'
        AND source = 'operational-store')
  );
