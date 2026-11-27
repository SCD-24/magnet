-- Owning component: operational-store (#977 phase 2, slice F2b-1: the usage report role and log).
-- 1. Role platform_api_usage_report (NOLOGIN): the only role that may call registry.count_accounts()
--    outside registry_service, and the only one that touches runtime.usage_report_log. Platform API
--    reaches it with SET LOCAL ROLE inside a short transaction, so no other query of the service
--    holds the privilege. It gets USAGE on the two schemas, EXECUTE on the function and the
--    table grants below, and nothing else: no table privilege in registry, so it can read three
--    integers and not one account row. registry_service is not granted to platform-api, because it
--    can also decide and list accounts.
-- 2. runtime.usage_report_log: one row per UTC day on which a report was claimed. The unique `day`
--    is the claim: INSERT ... ON CONFLICT (day) DO NOTHING is atomic across replicas and restarts
--    and holds nothing while the POST runs. A row left `pending` after a crash counts as that day's
--    attempt (no resend). The row holds the three counts and the outcome, never the body, the URL,
--    the key, the key id or the instance id. It is server state, not tenant data: no user_id and no
--    row-level security (as runtime.instance, 0245). There is no DELETE grant and no pruning
--    (about 365 small rows a year).
-- The role is granted the 0029/0246 way: WITH INHERIT FALSE, SET TRUE to the migrator, and to the
-- dev service role only where it exists. Helm and production database roles need the same grant (see the
-- release note).
-- Locks: CREATE TABLE on a new table; no existing table is locked.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_usage_report') THEN
    CREATE ROLE platform_api_usage_report NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_usage_report', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_usage_report TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.usage_report_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  day date NOT NULL UNIQUE,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome text NOT NULL CHECK (outcome IN
    ('pending', 'ok', 'http_error', 'timeout', 'network_error', 'count_error', 'bad_counts')),
  reason text CHECK (length(reason) <= 64),
  http_status smallint CHECK (http_status BETWEEN 100 AND 599),
  host text CHECK (length(host) <= 253),
  accounts_total integer CHECK (accounts_total >= 0),
  accounts_approved integer CHECK (accounts_approved >= 0),
  accounts_active_30d integer CHECK (accounts_active_30d >= 0)
);

ALTER TABLE runtime.usage_report_log OWNER TO runtime_owner;

GRANT USAGE ON SCHEMA registry TO platform_api_usage_report;
GRANT EXECUTE ON FUNCTION registry.count_accounts() TO platform_api_usage_report;
GRANT USAGE ON SCHEMA runtime TO platform_api_usage_report;
GRANT SELECT, INSERT ON runtime.usage_report_log TO platform_api_usage_report;
GRANT UPDATE (outcome, reason, http_status, host, finished_at,
              accounts_total, accounts_approved, accounts_active_30d)
  ON runtime.usage_report_log TO platform_api_usage_report;

-- Dev service role may SET ROLE to the NOLOGIN role, only where it exists, and does not inherit it:
-- that role has no access on its own, only inside the SET LOCAL ROLE transaction (as 0246).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    EXECUTE 'GRANT platform_api_usage_report TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
