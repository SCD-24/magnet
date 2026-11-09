-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- An approved package (0077) installs either from the VM's apt repositories or from a local
-- .deb file in the user's home. A deb row remembers the file's path, its SHA-256 and the package
-- version inside it, so a reinstall can check the file is still the one approved. Existing rows
-- are apt rows. The grants of 0077 already cover the new columns.
ALTER TABLE computer.approved_package
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'apt',
  ADD COLUMN IF NOT EXISTS deb_path text NULL,
  ADD COLUMN IF NOT EXISTS deb_sha256 text NULL,
  ADD COLUMN IF NOT EXISTS deb_version text NULL;

ALTER TABLE computer.approved_package
  DROP CONSTRAINT IF EXISTS approved_package_source_check;
ALTER TABLE computer.approved_package
  ADD CONSTRAINT approved_package_source_check CHECK (source IN ('apt', 'deb'));

-- An apt row has no deb columns; a deb row has all three, well formed.
ALTER TABLE computer.approved_package
  DROP CONSTRAINT IF EXISTS approved_package_deb_check;
ALTER TABLE computer.approved_package
  ADD CONSTRAINT approved_package_deb_check CHECK (
    (source = 'apt' AND deb_path IS NULL AND deb_sha256 IS NULL AND deb_version IS NULL)
    OR (source = 'deb'
        AND deb_path IS NOT NULL AND deb_path LIKE '/home/%' AND length(deb_path) <= 512
        AND deb_sha256 IS NOT NULL AND deb_sha256 ~ '^[0-9a-f]{64}$'
        AND deb_version IS NOT NULL AND length(deb_version) BETWEEN 1 AND 128)
  );
