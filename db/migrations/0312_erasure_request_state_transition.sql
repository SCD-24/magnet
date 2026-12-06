-- Owning component: operational-store (schema registry; additive, idempotent).
-- Refs #1430 (E2 slice 1, infosec review of #1458, L1). Builds on 0310.
--
-- 0310 grants platform_api_erasure UPDATE (state, cancelled_at) on registry.erasure_request, and
-- the CHECK only ties cancelled_at to state = 'cancelled'. So a defect or an injection in Platform
-- API could set state to 'running' or 'done' (slice 3's job keys on state), or flip a cancelled
-- request back to 'pending' with cancelled_at NULL, which would skip the step-up gate of the POST
-- route and its audit event.
--
-- This BEFORE UPDATE trigger lets platform_api_erasure make exactly one change: an own row from
-- 'pending' to 'cancelled'. Every other state change, and any change of a row that is not
-- 'pending', raises 42501. A no-op update of a row that is already 'cancelled' (state unchanged
-- and cancelled_at unchanged) is not a transition and stays allowed, so a repeated cancel is
-- harmless. Other roles (the owner, the later job's role) are not restricted by this trigger: the
-- job role will get its own grant and its own transition rules in the slice that adds it.
--
-- The trigger function is SECURITY INVOKER on purpose: current_user is then the role that runs
-- the UPDATE (platform_api_erasure after SET LOCAL ROLE), which is the value it tests. It reads
-- only OLD and NEW. A role that owns the table could drop the trigger; the grants of 0310 do not
-- give platform_api_erasure that right.
-- Locks: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on registry.erasure_request, a new, small table;
-- bounded by lock_timeout.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION registry.erasure_request_guard_state() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF current_user = 'platform_api_erasure' THEN
    IF OLD.state = 'pending' AND NEW.state = 'cancelled' THEN
      RETURN NEW;
    END IF;
    IF OLD.state = 'cancelled' AND NEW.state = 'cancelled'
       AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'erasure request state may only change from pending to cancelled'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION registry.erasure_request_guard_state() OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.erasure_request_guard_state() FROM PUBLIC;

DROP TRIGGER IF EXISTS erasure_request_guard_state ON registry.erasure_request;
CREATE TRIGGER erasure_request_guard_state
  BEFORE UPDATE ON registry.erasure_request
  FOR EACH ROW EXECUTE FUNCTION registry.erasure_request_guard_state();
