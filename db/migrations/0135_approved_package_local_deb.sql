ALTER TABLE computer.approved_package
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'apt',
  ADD COLUMN IF NOT EXISTS deb_path text NULL,
  ADD COLUMN IF NOT EXISTS deb_sha256 text NULL,
  ADD COLUMN IF NOT EXISTS deb_version text NULL;

ALTER TABLE computer.approved_package
  DROP CONSTRAINT IF EXISTS approved_package_source_check;
ALTER TABLE computer.approved_package
  ADD CONSTRAINT approved_package_source_check CHECK (source IN ('apt', 'deb'));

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
