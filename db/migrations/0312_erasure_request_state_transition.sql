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
