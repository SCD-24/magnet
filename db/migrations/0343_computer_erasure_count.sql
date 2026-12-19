-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Refs #171, #1430 (account erasure, stage 3 and stage 10; docs/architecture/account-erasure-worker.md
-- section 4.1). Builds on 0028 (computer.vm) and 0341 (computer.erasure_running).
--
-- computer.erasure_count(user_id): how many computer.vm rows the user has, shared and isolated
-- alike. The rows are the only record that a VM's files exist, so stage 10 (erasure_verify) counts
-- them as part of the inventory and rewinds to stage 3 on a non-zero count; EraseUserComputers
-- answers remaining = 0 only when this count is 0.
--
-- Who may call it: computer_owner only, deliberately. It counts across tenants by an id argument
-- (the verify runs as a definer with no app.user_id of the user), so it must not be callable by
-- computer_service, by any service role or by PUBLIC: the function that verifies an erasure is
-- granted EXECUTE by its own migration, when that function exists (#1430). It returns one integer
-- and no row data. It reads computer.vm through the idle_scan policy (0028), which lets
-- computer_owner SELECT only while current_user = 'computer_owner', that is inside a SECURITY
-- DEFINER function owned by it.
-- Locks: CREATE OR REPLACE FUNCTION takes no lock that blocks readers or writers of computer.vm.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION computer.erasure_count(p_user_id text)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT count(*)::integer FROM computer.vm v WHERE v.user_id = p_user_id
$$;
ALTER FUNCTION computer.erasure_count(text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.erasure_count(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.erasure_count(text) TO computer_owner;
