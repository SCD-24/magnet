GRANT USAGE ON SCHEMA registry TO scheduler_service;
GRANT EXECUTE ON FUNCTION registry.get_account_status(public.ulid) TO scheduler_service;
