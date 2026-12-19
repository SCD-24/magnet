-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Refs #165 (multi-node home-disk backing, design note slice 1: expand step only). Builds on 0028.
--
-- Where a VM's home disk (workspace.ext4, mounted at /home) lives and which copy of it is current.
-- Nothing reads or writes these columns yet: computer-runtime's SELECT and UPDATE lists name their
-- columns, so no behaviour changes until a later slice (driver rule, placement, lease fencing).
--
--   pinned_node_id          the node that holds the only current copy of the disk; null when any
--                           node may boot the VM. Free text (a node name), never empty.
--   disk_generation         bumped by the runtime on every cold shutdown; starts at 0.
--   lease_epoch             fencing token taken by a boot; only ever grows; starts at 0.
--   durable_disk_ref        object key of the durable copy of the disk; null when there is none.
--   durable_disk_generation the disk_generation that copy holds; set and cleared with the ref, and
--                           never ahead of disk_generation.
--
-- Existing rows get the defaults (no pin, generations 0, no durable copy), which is today's
-- single-node behaviour. The columns are NOT NULL only where a constant default exists, so the add
-- is a catalog change and needs no table rewrite. The CHECK constraints are validated against the
-- existing rows (computer.vm holds one row per user and per isolated agent: a short scan).
-- Locks: adding the columns and the constraints takes ACCESS EXCLUSIVE on computer.vm for
-- the length of that scan; lock_timeout makes the migration fail fast instead of queueing behind a
-- long transaction and blocking every reader of the table. CREATE INDEX is not CONCURRENTLY
-- because the migration runner applies each file in one transaction, and the partial index is
-- empty at creation (every pin is null).
-- RLS, owner and grants are unchanged: computer_service already has SELECT, INSERT and UPDATE on
-- the whole table (0028), which covers new columns.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS pinned_node_id text
    CONSTRAINT vm_pinned_node_id_nonempty CHECK (pinned_node_id <> ''),
  ADD COLUMN IF NOT EXISTS disk_generation bigint NOT NULL DEFAULT 0
    CONSTRAINT vm_disk_generation_nonneg CHECK (disk_generation >= 0),
  ADD COLUMN IF NOT EXISTS lease_epoch bigint NOT NULL DEFAULT 0
    CONSTRAINT vm_lease_epoch_nonneg CHECK (lease_epoch >= 0),
  ADD COLUMN IF NOT EXISTS durable_disk_ref text
    CONSTRAINT vm_durable_disk_ref_nonempty CHECK (durable_disk_ref <> ''),
  ADD COLUMN IF NOT EXISTS durable_disk_generation bigint
    CONSTRAINT vm_durable_disk_generation_nonneg CHECK (durable_disk_generation >= 0);

-- The ref and the generation it holds are set together, and a copy is never newer than the disk.
ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_durable_disk_pair;
ALTER TABLE computer.vm ADD CONSTRAINT vm_durable_disk_pair
  CHECK ((durable_disk_ref IS NULL) = (durable_disk_generation IS NULL));
ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_durable_disk_not_ahead;
ALTER TABLE computer.vm ADD CONSTRAINT vm_durable_disk_not_ahead
  CHECK (durable_disk_generation IS NULL OR durable_disk_generation <= disk_generation);

-- "Which VMs are pinned to this node" (node loss, drain) reads only the pinned rows.
CREATE INDEX IF NOT EXISTS vm_pinned_node_idx
  ON computer.vm (pinned_node_id) WHERE pinned_node_id IS NOT NULL;
