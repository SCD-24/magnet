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

ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_durable_disk_pair;
ALTER TABLE computer.vm ADD CONSTRAINT vm_durable_disk_pair
  CHECK ((durable_disk_ref IS NULL) = (durable_disk_generation IS NULL));
ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_durable_disk_not_ahead;
ALTER TABLE computer.vm ADD CONSTRAINT vm_durable_disk_not_ahead
  CHECK (durable_disk_generation IS NULL OR durable_disk_generation <= disk_generation);

CREATE INDEX IF NOT EXISTS vm_pinned_node_idx
  ON computer.vm (pinned_node_id) WHERE pinned_node_id IS NOT NULL;
