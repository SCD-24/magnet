-- Owning component: operational-store (per-routine grant store; additive, idempotent).
-- Refs #860 (F3, section 1). The grant an unattended run of one routine may use to start programs,
-- decided by the user in advance (contract: packages/runtime-contracts/src/routine-grant.ts). This
-- migration only stores it: nothing reads it to allow or refuse a call yet (the Guard stage is a
-- later change), so behaviour is unchanged.
--
-- One row per grant, never rewritten: a new grant revokes the active one (revoked_at) and inserts
-- another, so the table is also the history of what the user granted and when. At most one row per
-- routine is active (revoked_at IS NULL). created_at and expires_at are epoch seconds set by the
-- platform-api route from the database clock, never taken from the request (infosec N3);
-- spec_hash is routineSpecHash (SHA-256 hex over agent, kind, event filter and prompt, see
-- packages/runtime-contracts/src/routine-grant.ts) of the routine the grant was given for, taken
-- from the stored routine in the same transaction, so an edited spec no longer matches it. The
-- cron schedule, timezone and delivery are not in the hash: routines-store revokes the active grant
-- when one of them changes (infosec L2).
-- commands, hosts and limits are validated by routineGrantSchema before they are stored; the checks
-- below only keep a row that bypassed the route inside the contract's hard bounds.
CREATE TABLE IF NOT EXISTS scheduling.routine_grant (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  routine_id public.ulid NOT NULL REFERENCES scheduling.routine (id) ON DELETE CASCADE,
  spec_hash text NOT NULL CHECK (spec_hash ~ '^[0-9a-f]{64}$'),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  -- At most 30 days (ROUTINE_GRANT_MAX_TTL_S).
  expires_at bigint NOT NULL,
  commands jsonb NOT NULL CHECK (jsonb_typeof(commands) = 'array'
                                 AND jsonb_array_length(commands) BETWEEN 1 AND 32),
  hosts jsonb NOT NULL CHECK (jsonb_typeof(hosts) = 'array' AND jsonb_array_length(hosts) <= 32),
  limits jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
  -- Set once, when the user revokes the grant or replaces it with a new one; the trigger below
  -- refuses to change or clear it afterwards (infosec L1).
  revoked_at bigint CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CONSTRAINT routine_grant_ttl CHECK (expires_at > created_at AND expires_at - created_at <= 2592000)
);
CREATE UNIQUE INDEX IF NOT EXISTS routine_grant_active_idx
  ON scheduling.routine_grant (routine_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS routine_grant_user_idx
  ON scheduling.routine_grant (user_id, routine_id, id DESC);

-- A revoked grant stays revoked: revoked_at, once set, cannot be changed or cleared, and an active
-- grant cannot be "updated" to still-active. The column ACL below already limits the update to
-- revoked_at; this closes the one write it leaves (revoked_at = NULL brings a grant back).
CREATE OR REPLACE FUNCTION scheduling.routine_grant_revoke_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'routine_grant_revoked_at_is_set_once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
ALTER FUNCTION scheduling.routine_grant_revoke_once() OWNER TO scheduling_owner;
REVOKE ALL ON FUNCTION scheduling.routine_grant_revoke_once() FROM PUBLIC;

ALTER TABLE scheduling.routine_grant OWNER TO scheduling_owner;
DROP TRIGGER IF EXISTS routine_grant_revoke_once ON scheduling.routine_grant;
CREATE TRIGGER routine_grant_revoke_once
  BEFORE UPDATE OF revoked_at ON scheduling.routine_grant
  FOR EACH ROW EXECUTE FUNCTION scheduling.routine_grant_revoke_once();
ALTER TABLE scheduling.routine_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduling.routine_grant FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON scheduling.routine_grant;
CREATE POLICY tenant_isolation ON scheduling.routine_grant
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND routine_id IN (
      SELECT id FROM scheduling.routine WHERE user_id = current_setting('app.user_id', true))
  );

-- platform-api reads, inserts, and sets revoked_at: no other column is ever updated and no row is
-- deleted by a role (a routine's delete removes its grants through the foreign key).
GRANT SELECT, INSERT ON scheduling.routine_grant TO platform_api_routines;
GRANT UPDATE (revoked_at) ON scheduling.routine_grant TO platform_api_routines;
