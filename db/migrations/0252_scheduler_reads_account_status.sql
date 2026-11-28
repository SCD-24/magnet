-- Owning component: operational-store (schema registry; the scheduler's account-status read).
-- The task scheduler starts no new routine, schedule or event-trigger run for a suspended account
-- (0250). It reads the status through registry.get_account_status (0136, SECURITY DEFINER, owner
-- registry_owner, 'pending' when there is no row): scheduler_service gets USAGE on schema registry
-- and EXECUTE on that one function, and no table privilege in registry, so it can read one status
-- string per user and not one account row. Nothing else changes.
-- Locks: grants only; no table is locked.

GRANT USAGE ON SCHEMA registry TO scheduler_service;
GRANT EXECUTE ON FUNCTION registry.get_account_status(public.ulid) TO scheduler_service;
