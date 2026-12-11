-- Owning component: operational-store (runtime schema; additive, idempotent).
-- Refs #45 (infosec G2 on P7). A secret window belongs to one exec and closes when that exec ends
-- (0324). The Guard refuses to open a window for an exec that has ended, but it knew that only from
-- a closed window row of the exec (I1). An exec whose close arrived before its first open left no
-- row, so a later open succeeded and the window stayed usable for up to 10 minutes after its exec
-- had ended (and, on a shared computer with root on, by any root process there).
-- This table is the missing marker: one row says "this exec of this task has ended". The Guard
-- writes it in the same transaction that closes the exec's windows, under the exec's advisory lock,
-- and every open checks it under the same lock. Nothing else reads or writes it.
-- Design, mirroring 0324:
--  - user_id is the tenant. Row-level security: ENABLE and FORCE, tenant_isolation on
--    user_id = app.user_id for USING and WITH CHECK. The Guard sets app.user_id before every
--    statement.
--  - (user_id, task_id, exec_id) is the key: one marker per exec, a second close changes nothing.
--  - task_id has no foreign key, for the reason 0324 gives for secret_window.task_id: a purge of a
--    task must not wait on a row of this table. exec_id is 1..128 characters as in secret_window.
--  - ended_at is a column default (now(), the transaction time) that no service role may set, and
--    the row cannot be updated: a marker can be neither back-dated nor moved.
--  - Grants (explicit; nothing to PUBLIC): policy_owner (the Policy Guard) gets SELECT and INSERT on
--    (user_id, task_id, exec_id). No UPDATE and no DELETE: a retention sweep for old markers (and
--    for closed windows, 0324) is a later change, and account erasure removes a user's rows
--    by user_id. The agent worker and every other service role get nothing.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.

CREATE TABLE IF NOT EXISTS runtime.secret_exec_end (
  user_id public.ulid NOT NULL,
  task_id public.ulid NOT NULL,
  exec_id text NOT NULL CHECK (char_length(exec_id) BETWEEN 1 AND 128),
  ended_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, task_id, exec_id)
);

ALTER TABLE runtime.secret_exec_end OWNER TO runtime_owner;
ALTER TABLE runtime.secret_exec_end ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.secret_exec_end FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.secret_exec_end;
CREATE POLICY tenant_isolation ON runtime.secret_exec_end
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

REVOKE ALL ON runtime.secret_exec_end FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT ON runtime.secret_exec_end TO policy_owner;
    GRANT INSERT (user_id, task_id, exec_id) ON runtime.secret_exec_end TO policy_owner;
  END IF;
END
$$;
