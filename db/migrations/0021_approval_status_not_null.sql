ALTER TABLE policy.approval NO FORCE ROW LEVEL SECURITY;
UPDATE policy.approval SET status = 'pending' WHERE status IS NULL;
ALTER TABLE policy.approval FORCE ROW LEVEL SECURITY;

ALTER TABLE policy.approval ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE policy.approval ALTER COLUMN status SET NOT NULL;

ALTER TABLE policy.approval VALIDATE CONSTRAINT approval_status_check;
