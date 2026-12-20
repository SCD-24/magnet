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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    EXECUTE 'GRANT platform_api_usage_report TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
