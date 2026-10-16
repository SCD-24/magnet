-- Owning component: operational-store (approval status hardening; idempotent).
-- policy.approval.status was nullable with no default, so a NULL-status row was
-- invisible to GET /v1/approvals?status=pending. Backfill, then forbid NULL.

-- policy.approval is FORCE ROW LEVEL SECURITY and the migration session has no
-- app.user_id, so tenant_isolation would hide every row from the backfill.
-- FORCE is lifted only for the UPDATE and restored below, in this same
-- transaction (one transaction per migration file), so it is never left off.
ALTER TABLE policy.approval NO FORCE ROW LEVEL SECURITY;
UPDATE policy.approval SET status = 'pending' WHERE status IS NULL;
ALTER TABLE policy.approval FORCE ROW LEVEL SECURITY;

ALTER TABLE policy.approval ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE policy.approval ALTER COLUMN status SET NOT NULL;

-- approval_status_check was added NOT VALID in 0010; every row now satisfies it.
ALTER TABLE policy.approval VALIDATE CONSTRAINT approval_status_check;
