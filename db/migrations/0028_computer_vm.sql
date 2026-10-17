-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- A user has at most one shared VM; an isolated VM belongs to exactly one agent and is only
-- ever created for an agent the user owns. No row means the VM does not exist yet ("none").
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'computer_owner') THEN
    CREATE ROLE computer_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'computer_service') THEN
    CREATE ROLE computer_service NOLOGIN;
  END IF;
  -- Same as 0012: keep SET (tests SET ROLE into it) but drop INHERIT, so the RESTRICTIVE
  -- insert policy below does not bind the migrator.
  IF pg_has_role(current_user, 'computer_service', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE',
                   'computer_service', current_user);
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS computer;
ALTER SCHEMA computer OWNER TO computer_owner;

CREATE TABLE IF NOT EXISTS computer.vm (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('shared', 'isolated')),
  agent_id public.ulid,
  state text NOT NULL
    CHECK (state IN ('starting', 'running', 'paused', 'hibernated', 'archived', 'failed')),
  shared_enabled boolean NOT NULL DEFAULT false,
  image_version text NOT NULL,
  last_active_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vm_kind_agent CHECK (
    (kind = 'shared' AND agent_id IS NULL) OR (kind = 'isolated' AND agent_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS vm_one_shared_per_user
  ON computer.vm (user_id) WHERE kind = 'shared';
CREATE UNIQUE INDEX IF NOT EXISTS vm_one_isolated_per_agent
  ON computer.vm (agent_id) WHERE kind = 'isolated';
-- The idle loop scans live VMs by last activity.
CREATE INDEX IF NOT EXISTS vm_idle_scan_idx
  ON computer.vm (state, last_active_at) WHERE state IN ('running', 'paused', 'hibernated');

CREATE TABLE IF NOT EXISTS computer.desktop (
  vm_id public.ulid NOT NULL REFERENCES computer.vm (id) ON DELETE CASCADE,
  agent_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  display int NOT NULL CHECK (display >= 0),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'idle', 'closed')),
  PRIMARY KEY (vm_id, agent_id),
  UNIQUE (vm_id, display)
);

ALTER TABLE computer.vm OWNER TO computer_owner;
ALTER TABLE computer.desktop OWNER TO computer_owner;

ALTER TABLE computer.vm ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.vm FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.vm;
CREATE POLICY tenant_isolation ON computer.vm
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND (
      kind = 'shared'
      OR agent_id IN (
        SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
    )
  );

ALTER TABLE computer.desktop ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.desktop FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.desktop;
CREATE POLICY tenant_isolation ON computer.desktop
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

-- The idle loop must find idle VMs across tenants before any app.user_id is known. FORCE RLS
-- filters even the table owner, so (as in 0010) computer_owner may SELECT, but only while
-- current_user is computer_owner: inside the SECURITY DEFINER function below, never in an
-- ordinary tenant session. Every state change still runs under the VM user's tenant_isolation.
DROP POLICY IF EXISTS idle_scan ON computer.vm;
CREATE POLICY idle_scan ON computer.vm
  FOR SELECT TO computer_owner USING (current_user = 'computer_owner');

CREATE OR REPLACE FUNCTION computer.list_idle_vms(
  p_state text, p_before timestamptz, p_limit int
) RETURNS TABLE (id public.ulid, user_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT v.id, v.user_id FROM computer.vm v
  WHERE v.state = p_state AND v.last_active_at <= p_before
  ORDER BY v.last_active_at
  LIMIT p_limit
$$;
ALTER FUNCTION computer.list_idle_vms(text, timestamptz, int) OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.list_idle_vms(text, timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.list_idle_vms(text, timestamptz, int) TO computer_service;

-- The isolated-VM WITH CHECK above reads registry.agent as the invoking role.
GRANT USAGE ON SCHEMA computer TO computer_service;
GRANT USAGE ON SCHEMA registry TO computer_service;
GRANT SELECT (id, owner_id) ON registry.agent TO computer_service;
GRANT SELECT, INSERT, UPDATE ON computer.vm TO computer_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.desktop TO computer_service;

-- computer_service may append exactly two event shapes: system computer.state_changed
-- events from computer-runtime, and the VM-side shared_file.* audit events that 0026
-- allowed (untrusted, source agent:*). Restrictive policies are ANDed, so both shapes
-- live in one policy that replaces 0026's computer_service_insert_types.
GRANT USAGE ON SCHEMA event_log TO computer_service;
GRANT INSERT ON event_log.event TO computer_service;
DROP POLICY IF EXISTS computer_insert_types ON event_log.event;
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type = 'computer.state_changed' AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_computer_runtime') THEN
    GRANT computer_service TO magnet_computer_runtime;
  END IF;
END
$$;
