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

The Node service, Rust service, `temporal-server` and web app images carry this file as
`/licenses/THIRD_PARTY.md`.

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
- License text: [Apache License 2.0](#apache-license-20) below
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
  - License text: [Apache License 2.0](#apache-license-20) below
- `deploy/ci/schemas/crds/`: https://github.com/datreeio/CRDs-catalog
  - License: MIT, Copyright (c) 2022 datree.io
  - License text: `deploy/ci/schemas/crds/LICENSE`

## Apache License 2.0

The text from https://www.apache.org/licenses/LICENSE-2.0.txt, for the components above that refer to it.

```text

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```
