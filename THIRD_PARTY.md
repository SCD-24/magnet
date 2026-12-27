# Third-party components

This file lists the third-party source copied or adapted into this repository, and the components
that need a note of their own. It is not a full list of dependencies. The npm packages are in
`pnpm-lock.yaml` and `infra/tls-init/package-lock.json`, the Rust crates in `Cargo.lock`, and the Go
modules in `infra/temporal-server/go.mod`. The containers Magnet runs are in `docker-compose.yml`,
`deploy/compose/` and the Helm chart, and the helper image of the backup, restore and uninstall
scripts is in `deploy/backup/` and `deploy/uninstall.sh`. The base images, and the other packages
installed into the images Magnet builds, are in the Dockerfiles in `deploy/docker/` and `infra/`, and
in the inline ones in `docker-compose.yml`. Firecracker and the guest kernel are in
`scripts/agent-vm-image.sh`. The Helm charts, images, providers and modules
of a cluster install, and k3s on Hetzner, are in `infra/tofu/`. Each component keeps its own license.

## PGSTY Silo (bundled object store, local/dev Docker Compose only)

- Project: https://github.com/pgsty/silo, a community-maintained fork of MinIO, published by PGSTY.
  Not affiliated with or endorsed by MinIO, Inc.
- License: GNU AGPL-3.0 (`org.opencontainers.image.licenses`: AGPL-3.0-or-later).
- Used as the pinned image `docker.io/pgsty/silo:RELEASE.2026-11-12T00-00-00Z` (digest in
  `docker-compose.yml`). Magnet talks to it over the network through the S3 API only; it does not
  modify, rebuild or link it. Its source is at the project URL above, at the release tag.
- Scope: the Compose dev stack. The Helm chart does not deploy it; production users bring their own
  S3-compatible store.

## Rust crates compiled into the Rust service binaries and the vm-daemon

The Rust services and the vm-daemon statically link the crates in `Cargo.lock`, which keep their own
licenses. The TLS provider is AWS-LC, a C cryptography library, behind rustls's aws-lc-rs
provider (the TLS key exchange X25519MLKEM768 and the classical groups come from it):

- `aws-lc-rs` 1.19.0, https://crates.io/crates/aws-lc-rs. SPDX: `ISC AND (Apache-2.0 OR ISC)`.
- `aws-lc-sys` 0.47.0 (AWS-LC source, built by a C compiler at build time),
  https://crates.io/crates/aws-lc-sys. SPDX:
  `ISC AND (Apache-2.0 OR ISC) AND Apache-2.0 AND MIT AND BSD-3-Clause AND (Apache-2.0 OR ISC OR MIT) AND (Apache-2.0 OR ISC OR MIT-0)`.
- Both are used unmodified, as published on crates.io. The full license texts ship in each crate's
  `LICENSE` file. The versions are pinned by `Cargo.lock`.
- Magnet's TLS provider setup is `crates/service-kit/src/tls_provider.rs`.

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

## SPIRE API protos (copied files)

- Project: https://github.com/spiffe/spire-api-sdk
- License: Apache-2.0, Copyright The SPIRE Contributors
- License text: https://github.com/spiffe/spire-api-sdk/blob/v1.15.3/LICENSE
- Version: tag v1.15.3
- Magnet files: the `.proto` files in `proto/spire/`, unmodified except for a `// Source:` line
  added at the top of each, and the TypeScript generated from them in
  `packages/guard-proto/src/gen/spire/`, which is part of the Node service images.

## Temporal (adapted source)

Both projects are MIT licensed. The license text is the same for both and follows the list.

- `infra/temporal-server/main.go`, adapted from `cmd/server/main.go` of
  https://github.com/temporalio/temporal at tag v1.32.3. It is compiled into Magnet's
  `temporal-server` binary, which also links that project as a Go module.
  - Copyright (c) 2025 Temporal Technologies Inc. All rights reserved.
  - Copyright (c) 2020 Uber Technologies, Inc.
- `proto/vendor/temporal/`, a hand-written subset of the protos of
  https://github.com/temporalio/api at tag v1.37.0. The Rust code generated from it is part of
  `crates/guard-proto`.
  - Copyright (c) 2020 Temporal Technologies Inc. All rights reserved.

```text
The MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Kubernetes schemas (copied files, CI only)

Unmodified JSON schemas that the `Helm chart` CI job validates the rendered chart against. They are
not part of any Magnet image or binary. `docs/infrastructure.md` names the pinned commits.

- `deploy/ci/schemas/kubernetes/`: https://github.com/yannh/kubernetes-json-schema
  - License: Apache-2.0, Copyright (C) 2017 Gareth Rushgrove, Copyright (C) 2017 Yanh Hamon
  - Upstream license notice: `deploy/ci/schemas/kubernetes/LICENSE`
- `deploy/ci/schemas/crds/`: https://github.com/datreeio/CRDs-catalog
  - License: MIT, Copyright (c) 2022 datree.io
  - License text: `deploy/ci/schemas/crds/LICENSE`
