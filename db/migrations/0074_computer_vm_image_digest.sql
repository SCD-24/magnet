-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- The digest of the image (manifest.json `digest`) a VM last cold-booted from. A VM whose digest
-- is not the digest of its image now on disk is cold-booted instead of resumed or restored. Null
-- for rows from before this column and for VMs booted from an image without a digest.
ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS image_digest text;
