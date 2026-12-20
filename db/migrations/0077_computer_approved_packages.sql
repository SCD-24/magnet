CREATE TABLE IF NOT EXISTS computer.approved_package (
  user_id public.ulid NOT NULL,
  package text NOT NULL CHECK (package ~ '^[a-z0-9][a-z0-9+.-]{1,62}$'),
  approved_by_agent public.ulid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, package)
);

CREATE TABLE IF NOT EXISTS computer.package_offer (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  vm_id public.ulid NOT NULL REFERENCES computer.vm (id) ON DELETE CASCADE,
  packages text[] NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'installing', 'done')),
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz NULL,
  result jsonb NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS package_offer_one_open_per_vm
  ON computer.package_offer (vm_id) WHERE status IN ('pending', 'installing');

ALTER TABLE computer.approved_package OWNER TO computer_owner;
ALTER TABLE computer.package_offer OWNER TO computer_owner;

ALTER TABLE computer.approved_package ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.approved_package FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.approved_package;
CREATE POLICY tenant_isolation ON computer.approved_package
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE computer.package_offer ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.package_offer FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.package_offer;
CREATE POLICY tenant_isolation ON computer.package_offer
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA computer TO computer_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.approved_package TO computer_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.package_offer TO computer_service;

DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted',
              'computer.package_offer_opened', 'computer.packages_reinstalled',
              'computer.packages_reinstall_failed')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
