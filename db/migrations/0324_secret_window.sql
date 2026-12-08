-- Owning component: operational-store (runtime schema; additive, idempotent).
-- Refs #45 (P5). The table behind "secret windows": while one `exec` runs on a computer, the agent
-- that ran it may use one of its secrets through the egress proxy, and only for that command. One
-- row is one window. This migration builds the table and one flag; nothing reads or writes it yet
-- (the Policy Guard stores and lists windows in P6, `exec with_secret` is P7, "ask me each time"
-- is P9), so a deploy of this file alone changes no behaviour.
-- 1. runtime.user_secret.ask_each_time boolean NOT NULL DEFAULT false: the per-secret "Ask me each
--    time" switch (owner decision Q2). Existing rows get false, so nothing asks that did not before.
--    The Guard may read it (column grant below); the writers already hold table-level INSERT/UPDATE.
-- 2. runtime.secret_window:
--    - user_id is the tenant. Row-level security applies: ENABLE and FORCE, with tenant_isolation
--      on user_id = app.user_id for USING and WITH CHECK, as for runtime.user_secret (0086). The
--      Guard sets app.user_id before every statement, so every query is bounded to one tenant.
--    - secret_id is a foreign key that carries the tenant: (user_id, secret_id) must be a secret of
--      that user, so a row can never join one tenant's agent to another tenant's secret, even for
--      a role that bypasses RLS. Deleting the secret deletes its windows (short-lived, no value).
--    - vm_id, agent_id and task_id have no foreign key. computer.vm belongs to computer_owner: a
--      foreign key into it would make a VM delete, or a window insert, depend on cross-owner
--      privileges and row-level security of two schemas. Purging an agent or a task must not wait
--      on a window row either. The Guard takes the three ULIDs from the verified task and VM
--      placement; a window naming a VM that is gone is harmless and expires within 10 minutes.
--    - exec_id names the exec the window belongs to (the window closes when that exec ends).
--    - A window lives at most 10 minutes (owner decision Q5, the exec maximum): CHECK
--      expires_at > opened_at AND expires_at <= opened_at + 10 minutes. opened_at is a column
--      default (now(), the transaction time) that no service role may set, and the Guard may not
--      update expires_at, so a window cannot be back-dated or extended: it can only be closed.
--    - Close is final. A BEFORE UPDATE trigger (below) lets closed_at change only from NULL to a
--      time between opened_at and now(): never back to NULL (no reopening) and never to a later
--      time (no row that reads as both open and closed). It fires for every role, the owner too.
--    - Open means closed_at IS NULL. At most one open window per user, agent, secret and VM
--      (partial unique index). The database cannot compare with now() in an index, so a window
--      past expires_at stays "open" in the table until someone sets closed_at: the Guard must
--      treat expires_at <= now() as closed when it reads, and must close the expired row (UPDATE
--      closed_at) in the same transaction before it opens a new window for the same triple.
-- 3. Grants (explicit; nothing to PUBLIC):
--    - policy_owner (the Policy Guard): SELECT; INSERT on the columns it chooses (not opened_at,
--      not closed_at); UPDATE on closed_at only. No DELETE: a retention sweep for closed rows is a
--      later change. Only where the role exists, as 0321.
--    - agent worker and every other service role: nothing. The worker closes windows through the
--      Guard, not through SQL.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.

-- 1. ask_each_time.
ALTER TABLE runtime.user_secret
  ADD COLUMN IF NOT EXISTS ask_each_time boolean NOT NULL DEFAULT false;

-- 2. Target of the tenant-carrying foreign key.
CREATE UNIQUE INDEX IF NOT EXISTS user_secret_user_id_id_key
  ON runtime.user_secret (user_id, id);

CREATE TABLE IF NOT EXISTS runtime.secret_window (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  secret_id uuid NOT NULL,
  vm_id public.ulid NOT NULL,
  task_id public.ulid NOT NULL,
  exec_id text NOT NULL CHECK (char_length(exec_id) BETWEEN 1 AND 128),
  opened_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  CONSTRAINT secret_window_secret_fk FOREIGN KEY (user_id, secret_id)
    REFERENCES runtime.user_secret (user_id, id) ON DELETE CASCADE,
  CONSTRAINT secret_window_max_10_minutes
    CHECK (expires_at > opened_at AND expires_at <= opened_at + interval '10 minutes'),
  CONSTRAINT secret_window_closed_after_open CHECK (closed_at IS NULL OR closed_at >= opened_at)
);

-- Close is final: closed_at may only go from NULL to a time in [opened_at, now()]. The column
-- grant alone cannot say this, and the CHECK above does not stop NULL or a future time.
CREATE OR REPLACE FUNCTION runtime.secret_window_close_only() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $fn$
BEGIN
  IF NEW.closed_at IS NOT DISTINCT FROM OLD.closed_at THEN
    RETURN NEW;
  END IF;
  IF OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'secret_window % is closed; closed_at cannot change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'secret_window_close_is_final';
  END IF;
  IF NEW.closed_at IS NULL OR NEW.closed_at > pg_catalog.now() OR NEW.closed_at < OLD.opened_at THEN
    RAISE EXCEPTION 'secret_window % can only be closed at a time from opened_at to now()', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'secret_window_close_is_final';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION runtime.secret_window_close_only() FROM PUBLIC;
DROP TRIGGER IF EXISTS secret_window_close_only ON runtime.secret_window;
CREATE TRIGGER secret_window_close_only BEFORE UPDATE ON runtime.secret_window
  FOR EACH ROW EXECUTE FUNCTION runtime.secret_window_close_only();

-- One open window per agent, secret and VM (of one user).
CREATE UNIQUE INDEX IF NOT EXISTS secret_window_one_open
  ON runtime.secret_window (user_id, agent_id, secret_id, vm_id) WHERE closed_at IS NULL;
-- The proxy lists the open windows of one VM.
CREATE INDEX IF NOT EXISTS secret_window_open_by_vm
  ON runtime.secret_window (user_id, vm_id) WHERE closed_at IS NULL;

ALTER TABLE runtime.secret_window OWNER TO runtime_owner;
ALTER FUNCTION runtime.secret_window_close_only() OWNER TO runtime_owner;
ALTER TABLE runtime.secret_window ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.secret_window FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.secret_window;
CREATE POLICY tenant_isolation ON runtime.secret_window
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

-- 3. Grants.
REVOKE ALL ON runtime.secret_window FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT ON runtime.secret_window TO policy_owner;
    GRANT INSERT (id, user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at)
      ON runtime.secret_window TO policy_owner;
    GRANT UPDATE (closed_at) ON runtime.secret_window TO policy_owner;
    GRANT SELECT (ask_each_time) ON runtime.user_secret TO policy_owner;
  END IF;
END
$$;
