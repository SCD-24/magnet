-- Owning component: operational-store (user feedback reports; additive, idempotent).
-- A user files a bug, idea or other note from the app (/feedback). Each report is one row.
-- 1. runtime.feedback_report: RLS forced, tenant_isolation on user_id, so a user reads and writes
--    only their own reports. client holds the app's own facts (user agent, path, app version);
--    the API never puts a secret there.
-- 2. platform_api_feedback (new role, one per feature as for the other Platform API roles):
--    INSERT and SELECT only. Reports are never updated or deleted by a service role.
-- 3. runtime.list_feedback_reports(p_limit, p_before): the administrator list, across tenants,
--    newest first, ids below p_before (NULL: from the newest), at most 200 rows. SECURITY DEFINER
--    owned by runtime_owner (pattern: registry.list_pending_accounts, 0136); EXECUTE for
--    platform_api_feedback only, which checks that the caller is an administrator. The table is
--    FORCE RLS, so the owner reads it through owner_list_read, which admits only a statement run
--    as runtime_owner itself (a definer function); the migrator, which inherits runtime_owner,
--    is not admitted by it.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_feedback') THEN
    CREATE ROLE platform_api_feedback NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_feedback', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_feedback TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.feedback_report (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('bug', 'idea', 'other')),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 5000),
  thread_id public.ulid,
  agent_id public.ulid,
  client jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS feedback_report_user_idx ON runtime.feedback_report (user_id, id DESC);

ALTER TABLE runtime.feedback_report OWNER TO runtime_owner;
ALTER TABLE runtime.feedback_report ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.feedback_report FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.feedback_report;
CREATE POLICY tenant_isolation ON runtime.feedback_report
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS owner_list_read ON runtime.feedback_report;
CREATE POLICY owner_list_read ON runtime.feedback_report FOR SELECT TO runtime_owner
  USING (current_user = 'runtime_owner');

GRANT USAGE ON SCHEMA runtime TO platform_api_feedback;
GRANT SELECT, INSERT ON runtime.feedback_report TO platform_api_feedback;

DROP FUNCTION IF EXISTS runtime.list_feedback_reports(integer, public.ulid);
CREATE FUNCTION runtime.list_feedback_reports(p_limit integer, p_before public.ulid)
RETURNS TABLE (
  id public.ulid, user_id public.ulid, kind text, text text, thread_id public.ulid,
  agent_id public.ulid, client jsonb, created_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT f.id, f.user_id, f.kind, f.text, f.thread_id, f.agent_id, f.client, f.created_at
  FROM runtime.feedback_report f
  WHERE p_before IS NULL OR f.id < p_before
  ORDER BY f.id DESC
  LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
$$;
ALTER FUNCTION runtime.list_feedback_reports(integer, public.ulid) OWNER TO runtime_owner;
REVOKE EXECUTE ON FUNCTION runtime.list_feedback_reports(integer, public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.list_feedback_reports(integer, public.ulid)
  TO platform_api_feedback;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_feedback TO magnet_platform_api;
  END IF;
END
$$;
