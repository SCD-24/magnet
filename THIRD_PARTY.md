# Third-party components

Magnet runs these components as separate, unmodified containers or binaries. None is linked into
Magnet's own code. Each keeps its own license.

## PGSTY Silo (bundled object store, local/dev Docker Compose only)

- Project: https://github.com/pgsty/silo, a community-maintained fork of MinIO, published by PGSTY.
  Not affiliated with or endorsed by MinIO, Inc.
- License: GNU AGPL-3.0 (`org.opencontainers.image.licenses`: AGPL-3.0-or-later).
- Used as the pinned image `docker.io/pgsty/silo:RELEASE.2026-11-12T00-00-00Z` (digest in
  `docker-compose.yml`). Magnet talks to it over the network through the S3 API only; it does not
  modify, rebuild or link it. Its source is at the project URL above, at the release tag.
- Scope: the Compose dev stack. The Helm chart does not deploy it; production users bring their own
  S3-compatible store.
