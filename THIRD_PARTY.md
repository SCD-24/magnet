# Third-party components

Except for the adapted source in the Open Bot Avatar section below, Magnet runs these components as
separate, unmodified containers or binaries, and none is linked into Magnet's own code. Each keeps
its own license.

## PGSTY Silo (bundled object store, local/dev Docker Compose only)

- Project: https://github.com/pgsty/silo, a community-maintained fork of MinIO, published by PGSTY.
  Not affiliated with or endorsed by MinIO, Inc.
- License: GNU AGPL-3.0 (`org.opencontainers.image.licenses`: AGPL-3.0-or-later).
- Used as the pinned image `docker.io/pgsty/silo:RELEASE.2026-11-12T00-00-00Z` (digest in
  `docker-compose.yml`). Magnet talks to it over the network through the S3 API only; it does not
  modify, rebuild or link it. Its source is at the project URL above, at the release tag.
- Scope: the Compose dev stack. The Helm chart does not deploy it; production users bring their own
  S3-compatible store.

## Open Bot Avatar (adapted source, chat avatar UI)

- Project: https://github.com/DominikScholz/open-bot-avatar
- License: MIT, Copyright (c) 2026 Dominik Scholz
- Commit: e10afe49d46da8ffcc6545f5d6e8ba1de4ea8c5d
- Magnet files with adapted code: `apps/web-app/src/chat/avatar/*`. This source is copied into
  Magnet's code, not linked, and is adapted from the project at the commit above.

Full license text:

```text
MIT License

Copyright (c) 2026 Dominik Scholz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
