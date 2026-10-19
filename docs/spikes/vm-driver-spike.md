# VM driver spike (#182)

Status: findings, 2026-10-19. **The Firecracker-for-v1 / Cloud Hypervisor-fallback decision is still provisional.** The 4 GiB multi-desktop re-measure with a cold restore is done (see below). The decision now waits only on a fix for Firecracker's cold-wake path, measured on the production host type. This file sits in `docs/spikes/`, not `docs/architecture/`. The Architect can move it into the architecture docs through Forestree later.

## Question

Which VM technology should back `VmDriver` (`services/computer-runtime/src/driver.rs`)? The decision it serves is one VM per user, a desktop per agent, pause when idle, hibernate to a snapshot, and wake in seconds. Targets are a resume under 3 s and a full snapshot restore under 20 s.

## What was measured, and how

- Host: `grok-sandbox`, Debian 13, kernel 6.12, AMD Ryzen 9 7940HS, 2 vCPU, 3.8 GiB RAM. **The host is itself a VM**, so every guest ran under nested KVM (`kvm_amd nested=1`). This is the same L1/L2 layout as an AWS C8i, M8i or R8i instance with `NestedVirtualization=enabled`. Bare metal should be no slower.
- Guest: **1 GiB RAM, 2 vCPU.** Alpine 3.24 with Xvfb and a headful Chromium (remote debugging port on, about:blank), Firecracker CI kernel 6.1.155. All three VMMs used the same kernel and images. The root filesystem is ext4, and a second ext4 disk is mounted on `/home`.
- **2 GB and 4 GB guests were not measured.** grok-sandbox had only about 1.5 to 2.2 GiB free, so one 1 GiB guest ran at a time.
- Scripts: `scripts/spike/setup.sh` downloads the VMMs and kernel and checks their checksums, builds the image rootless through a QEMU builder VM, and smoke-boots each VMM. `scripts/spike/vm-bench.sh` does the timing. Both are rootless and need only a writable `/dev/kvm`. Raw results are in `scripts/spike/results/`.
- Timings:
  - Boot is from process start to Chromium answering on its DevTools port inside the guest.
  - Resume and restore are from the API call to the first new guest heartbeat. The heartbeat is written to the serial console every 100 ms.
  - Snapshots were written to, and restored from, local disk with a warm page cache. **Download from object storage is not included.**
- Runs: 3 cold boots per VMM (the 2nd and 3rd are resets: a fresh rootfs with the same `/home` disk), 5 pause/resume rounds, 3 snapshot/restore rounds.

## Measured results (medians, with min–max)

| | QEMU 10.0.13 (KVM, q35) | Firecracker v1.17.0 | Cloud Hypervisor v54.0 |
|---|---|---|---|
| Cold boot to Chromium ready | 5.09 s (5.00–5.20) | 6.97 s (6.23–7.69) | 5.88 s (5.32–5.99) |
| Pause (API) | 2 ms (1–3) | 1 ms (1–1) | 3 ms (2–11) |
| Resume to first heartbeat | 11 ms (6–52) | 8 ms (2–113) | 4 ms (4–10) |
| Full snapshot (save, VM paused) | 0.57 s (0.47–0.87) | 1.38 s (1.38–1.93) | 0.94 s (0.91–1.00) |
| Restore to first heartbeat | 0.35 s (0.26–0.43) | **0.12 s (0.08–0.14)** | 2.45 s (0.28–6.40) |
| Snapshot size on disk | 563 MiB (skips zero pages) | 1024 MiB | 1024 MiB |
| Snapshot memory, gzip -1 | 201 MiB | 200 MiB | 200 MiB |
| Host RSS, running | 647 MiB | 569 MiB | 578 MiB |
| Host RSS just after restore | 617 MiB | **61 MiB** (memory file mmapped lazily) | 1031 MiB (copied eagerly) |
| Paused guest stopped (heartbeat frozen) | 5/5 | 5/5 | 5/5 |
| `/home` and Chromium-profile markers survive reset | 3/3 | 3/3 | 3/3 |
| Markers survive snapshot/restore | 3/3 | 3/3 | 3/3 |

All three met the targets on this host. Resume took milliseconds, and the median restore was under 3 s. **The restore numbers are for a snapshot already on local disk, with a warm page cache.** They are not a hibernate wake (see the next section). Cloud Hypervisor's restore varied the most: 6.4 s, then 2.5 s, then 0.3 s. It reads the whole memory file at restore time, on a host with about 2 GiB free. Firecracker restores lazily, so its wake cost scales with the pages the guest actually touches.

## Hibernate wake: estimate, not measured

A real wake from hibernation first downloads the compressed snapshot from object storage, then decompresses it, and only then restores. Firecracker's 0.12 s restore and 61 MiB RSS come from lazily mmapping a memory file that was already on local disk. A cold wake has to fetch the whole compressed snapshot before that mmap can happen. So **Firecracker's restore advantage is unproven for hibernate**. It would only carry over if snapshots stay on node-local disk (which pins users to a node) or if we add a UFFD page server. Pause/resume is where the measured numbers apply directly.

**Estimate** = compressed snapshot size ÷ assumed download bandwidth + the measured local restore. Decompression time is not included. Sizes are the measured gzip -1 sizes for the 1 GiB guest.

| Estimate (1 GiB guest) | QEMU | Firecracker | Cloud Hypervisor |
|---|---|---|---|
| Compressed snapshot | 210.5 MB | 209.5 MB | 209.7 MB |
| Download at 100 MB/s | 2.11 s | 2.09 s | 2.10 s |
| Download at 1 GB/s | 0.21 s | 0.21 s | 0.21 s |
| Measured local restore (median) | 0.35 s | 0.12 s | 2.45 s |
| **Estimated wake at 100 MB/s** | **2.46 s** | **2.21 s** | **4.55 s** |
| **Estimated wake at 1 GB/s** | **0.56 s** | **0.33 s** | **2.66 s** |

At 100 MB/s the download dominates, and Firecracker and QEMU come out about equal. A measured cold path (compress, evict from the page cache, decompress, restore, first frame) is part of the re-measure.

## 4 GiB guest with 1–4 agent desktops (measured)

Second run, same host and kernel. Script: `scripts/spike/vm-bench-multi.sh`; raw results: `scripts/spike/results/2026-10-19-grok-sandbox-4gib-1to4-desktops.json`.

- **Host:** grok-sandbox resized to 7.9 GB, about 6 GB free.
- **Guest:** 4 GiB RAM and 2 vCPU, booted with 1, 2, 3 or 4 agent desktops. Each desktop has its own Xvfb display (1024×640), its own Chromium and profile under `/home/agent<n>`, and runs an animated page. All Chromium rendering is in software.
- **First drawn frame:** a probe in the guest hashes an `xwd` screenshot of each display, about every 20 ms plus capture time. "First frame" is the time from the resume or restore call until a desktop's probe reports a frame it hadn't seen before the pause. The table gives the slowest desktop. Probe resolution gets coarser with more desktops, roughly 0.1–0.2 s at 4.
- **Cold wake (simulated hibernate):**
  - snapshot the paused VM, stop it, and compress the snapshot with `zstd -1`;
  - evict the compressed files from the page cache with `fsync` + `posix_fadvise(POSIX_FADV_DONTNEED)` from Python. Without root we can't drop caches globally, but this evicts those files' clean pages;
  - then time decompress → restore → first heartbeat and first frame.
  - The decompressed files have just been written, so they're in the page cache, as they would be after a real download. **No object-store download is included.**
- **Per count:** 1 boot, 2 pause/resume rounds, 1 warm restore and 1 cold wake. Every run kept the guest frozen while paused, and the `/home` and Chromium-profile markers survived both the warm and the cold restore.

Memory per desktop (Firecracker; QEMU and Cloud Hypervisor were within about 5 MiB in the guest and about 80 MiB on the host):

| Desktops | Guest memory used (MiB) | Added by desktop *n* (MiB) | Firecracker host RSS (MiB) |
|---|---|---|---|
| 0 | 147 | – | 200 |
| 1 | 407 | 260 | 720 |
| 2 | 587 | 180 | 904 |
| 3 | 768 | 181 | 1086 |
| 4 | 945 | 176 | 1268 |

**The first desktop costs about 260 MiB in the guest, and each extra one about 180 MiB.** Host RSS grows by about 180 MiB per extra desktop, on top of about 720 MiB with one desktop. A 4-desktop user therefore uses about 1.3 GiB of host RAM while running.

| Hypervisor | Desktops | Resume → first frame (slowest desktop) | Snapshot raw / zstd -1 | Warm restore → first frame | Cold wake → first heartbeat | Cold wake → first frame |
|---|---|---|---|---|---|---|
| QEMU | 1 | 35 ms | 0.67 GiB / 214 MB | 0.47 s | 4.65 s | **4.89 s** |
| QEMU | 2 | 101 ms | 0.84 GiB / 244 MB | 0.66 s | 1.57 s | **1.57 s** |
| QEMU | 3 | 113 ms | 1.01 GiB / 274 MB | 0.64 s | 1.95 s | **2.08 s** |
| QEMU | 4 | 139 ms | 1.17 GiB / 303 MB | 1.09 s | 2.84 s | **2.97 s** |
| Firecracker | 1 | 32 ms | 4.00 GiB / 210 MB | 0.23 s | 5.38 s | **6.17 s** |
| Firecracker | 2 | 75 ms | 4.00 GiB / 239 MB | 1.51 s | 5.24 s | **6.79 s** |
| Firecracker | 3 | 93 ms | 4.00 GiB / 268 MB | 2.38 s | 5.24 s | **8.15 s** |
| Firecracker | 4 | 198 ms | 4.00 GiB / 299 MB | 3.43 s | 5.38 s | **9.37 s** |
| Cloud Hypervisor | 1 | 164 ms | 4.00 GiB / 209 MB | 4.31 s | 6.91 s | **7.82 s** |
| Cloud Hypervisor | 2 | 64 ms | 4.00 GiB / 239 MB | 4.21 s | 7.12 s | **8.61 s** |
| Cloud Hypervisor | 3 | 111 ms | 4.00 GiB / 268 MB | 4.31 s | 8.24 s | **9.80 s** |
| Cloud Hypervisor | 4 | 156 ms | 4.00 GiB / 298 MB | 4.28 s | 8.71 s | **10.33 s** |

Against Design's first-frame thresholds (under 2 s / 2–10 s / over 10 s):
- **Resume from pause:** every hypervisor at every count is under 2 s; the slowest was 0.2 s.
- **Warm local restore:** QEMU is under 2 s at all counts. Firecracker is under 2 s up to 2 desktops, and 2–3.4 s at 3–4 desktops. Cloud Hypervisor is about 4.3 s at all counts.
- **Cold wake:** QEMU is 1.6–4.9 s and Firecracker 6.2–9.4 s, so both are in the 2–10 s band. Cloud Hypervisor is 7.8–10.3 s, and goes over 10 s at 4 desktops.

**Why QEMU wins the cold wake:** its migration stream skips zero pages, so its raw snapshot is 0.67–1.17 GiB. Firecracker and Cloud Hypervisor write the full 4 GiB of guest memory, and decompressing that takes about 4.5–6 s before restore can start. Firecracker's restore itself is still lazy: the heartbeat returns 0.3–0.8 s after decompression. But its desktops then page in their memory before drawing, which adds up to about 4 s at 4 desktops. The gap comes from the snapshot format and memory loading, not from the hypervisor's restore path.

**Estimate** (measured cold wake + compressed size ÷ assumed download bandwidth; assumes download and decompression don't overlap):

| Estimate at 4 desktops | QEMU | Firecracker | Cloud Hypervisor |
|---|---|---|---|
| Measured cold wake + download at 100 MB/s | 6.0 s | 12.4 s | 13.3 s |
| Measured cold wake + download at 1 GB/s | 3.3 s | 9.7 s | 10.6 s |


## All candidates, all criteria

"Measured" means the table above. "Cited" means taken from the linked source, not measured here.

| Criterion | Firecracker | Cloud Hypervisor | QEMU/KVM via libvirt | containerd + Kata | Managed (E2B / Modal) |
|---|---|---|---|---|---|
| 1. Pause/resume, restore | Measured: 8 ms / 0.12 s | Measured: 4 ms / 2.45 s | Measured as plain QEMU (libvirt `managedsave` is the same migrate-to-file path, [cited](https://libvirt.org/manpages/virsh.html#managedsave)): 11 ms / 0.35 s | Cited: inherits the VMM it runs (Firecracker, Cloud Hypervisor or QEMU); container-level pause, and VM snapshot is not a supported Kata flow ([cited](https://github.com/kata-containers/kata-containers/tree/main/docs)) | Cited: E2B pause/resume of a sandbox, including memory ([cited](https://e2b.dev/docs/sandbox/persistence)); Modal sandbox memory snapshots ([cited](https://modal.com/docs/guide/sandbox-snapshots)) |
| 2. Snapshot size per hibernated user (1 GiB guest) | Measured: 1 GiB raw, 200 MiB gzip -1 | Measured: 1 GiB raw, 200 MiB gzip -1 | Measured: 563 MiB raw, 201 MiB gzip -1 | Cited: as the VMM | Cited: the provider stores it; billed per their pricing |
| 3. Isolation between users | Cited: KVM boundary, minimal device model, jailer (chroot, cgroups, seccomp) ([cited](https://github.com/firecracker-microvm/firecracker/blob/main/docs/jailer.md)) | Cited: KVM boundary, Rust device model, seccomp and Landlock ([cited](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/landlock.md)) | Cited: KVM boundary, but a much larger C device model; sVirt/SELinux confinement via libvirt ([cited](https://libvirt.org/drvqemu.html#security)) | Cited: KVM boundary per pod ([cited](https://github.com/kata-containers/kata-containers/blob/main/docs/design/architecture/README.md)) | Cited: Firecracker microVMs (E2B, [cited](https://e2b.dev/docs)); gVisor (Modal, [cited](https://modal.com/docs/guide/security)) |
| 4. Persistent disk across snapshot and reset | Measured: separate `/home` block device kept | Measured: as Firecracker; virtio-fs also available ([cited](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/fs.md)) | Measured: as Firecracker | Cited: volumes | Cited: provider-specific persistence |
| 5. Networking: default-deny, one egress route, SPIRE node attestation | Cited: tap device per VM, host nftables to the Egress Proxy ([cited](https://github.com/firecracker-microvm/firecracker/blob/main/docs/network-setup.md)); not measured, because creating a tap needs root | Cited: tap or vhost-user-net; not measured (root) | Cited: tap or bridge via libvirt; only QEMU user networking was used, for the image build | Cited: CNI | Cited: provider egress controls; SPIRE `spiffe://…/vm/<id>` would not apply |
| 6. Host requirements, dev story | Measured: rootless with a writable `/dev/kvm`; works nested. No macOS or Docker Desktop dev path | Measured: same | Measured: same; also runs on TCG without KVM, much slower | Cited: containerd plus KVM nodes | Cited: none; SaaS account |
| 7. Cost | Cited: needs KVM nodes: AWS C8i/M8i/R8i with nested virtualization at no extra charge, or `*.metal` ([cited](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nested-virtualization.html)); GKE nested virtualization ([cited](https://cloud.google.com/kubernetes-engine/docs/how-to/nested-virtualization)). Snapshot storage: S3 Standard pricing ([cited](https://aws.amazon.com/s3/pricing/)) applied to about 200 MiB per hibernated 1 GiB user | Same as Firecracker | Same as Firecracker | Same as Firecracker | Cited: per sandbox-second ([E2B](https://e2b.dev/pricing), [Modal](https://modal.com/pricing)) |
| 8. License, maturity | Apache-2.0; production at AWS Lambda and Fargate ([cited](https://firecracker-microvm.github.io/)) | Apache-2.0 / BSD-3; Linux Foundation project | GPL-2.0 (QEMU), LGPL-2.1 (libvirt); the most mature | Apache-2.0; OpenInfra project | Proprietary service (E2B infrastructure is Apache-2.0) |

## Recommendation (provisional)

**Firecracker for v1**, with **Cloud Hypervisor as the fallback** behind the same `VmDriver` seam. **After the 4 GiB re-measure this stays the pick, but still provisional.** Firecracker's cold wake has to come down before #184a commits to it (see the follow-ups).

- **What the measurements support:** pause/resume. All three resume in milliseconds, and the first new frame appears within 0.2 s even with 4 desktops. Memory sizing: about 260 MiB for the first desktop plus about 180 MiB for each extra one (guest), or about 1.3 GiB of host RSS for a running 4-desktop user.
- **Hibernate wake (now measured, without a download):** Firecracker's warm-restore lead does not carry over to a cold wake. With 4 desktops, the cold wake to first frame was 9.4 s for Firecracker, 3.0 s for QEMU and 10.3 s for Cloud Hypervisor. Adding an estimated download at 100 MB/s gives about 12.4, 6.0 and 13.3 s. All are under the 20 s target, but Firecracker and Cloud Hypervisor are near the top of Design's 2–10 s band.
- **Why Firecracker anyway:** the smallest attack surface, a supported jailer, a production multi-tenant record, and a clean self-host story. The cold-wake gap to QEMU comes from the full-size memory file, not the restore path, so it can be fixed inside a Firecracker driver: skip or punch out zero pages before upload, and stream the download into a UFFD page server instead of decompressing all 4 GiB first. Cloud Hypervisor was no better cold (10.3 s at 4 desktops), so it remains the fallback only for memory hotplug, virtio-fs or PCI passthrough.
- **What would change the pick:** if a zero-page-aware or UFFD Firecracker wake can't get under about 5 s at 4 desktops on the production host. Then QEMU's cold wake would justify reconsidering it, despite its larger device model, or using Cloud Hypervisor with hotplug.
- **What Firecracker gives up:** memory hotplug, virtio-fs and a GPU, and it has strict snapshot compatibility. `/shared` sync stays in vm-daemon, as designed, so virtio-fs isn't needed.
- **When Cloud Hypervisor becomes the pick:** if we need memory hotplug to add desktops without rebooting the VM, or virtio-fs or PCI passthrough. Its restore was slower and more variable here because it loads memory eagerly.
- **Out:** QEMU/libvirt is kept out of the multi-tenant path because of its larger device model, even though it was fast here. Kata is out entirely. A managed service conflicts with SPIRE identities for `vm/<id>` and the Egress Proxy route.

**Host type for `infra/tofu`:** a dedicated KVM node pool.
- AWS (EKS): C8i or M8i nodes with `cpu_options { nested_virtualization = "enabled" }`, which is the layout measured here, or `*.metal` instances for the best latency.
- GCP (GKE): a node pool with `advanced_machine_features { enable_nested_virtualization = true }` on N2-class machines.
- Size nodes by guest RAM. Running host RSS was about 0.55–0.65 GiB per 1 GiB guest with one desktop. Density with several desktops per VM is part of the re-measure.
- Pin a CPU template across the pool, so snapshots stay restorable (see the constraints below).

## `VmDriver` changes the real driver needs

1. **In this PR:** `VmDriverKind` and `VM_DRIVER` (`fake` by default; `firecracker` and `cloud-hypervisor` are reserved). computer-runtime refuses to start with an unimplemented driver instead of silently running the fake.
2. `VmSpec` gains `vcpus`, `memory_mib`, a rootfs image reference (from `image_version`), and a per-user persistent `home_disk` reference.
3. `hibernate` returns a `SnapshotRef { key, bytes }`, which is the compressed memory and state uploaded to object storage. `restore` takes that `SnapshotRef`, so lifecycle can record the key in the VM row.
   - **Snapshots are a cache, not the source of truth.** The contract says a failed `restore` falls back to a cold boot from the image plus the home disk. This matters because Firecracker only restores a snapshot on the same Firecracker version and a compatible CPU template.
4. Add `destroy(&self, vm)` for archive. It stops the process and deletes the snapshot objects, but not the home disk.
   - The `reset` doc comment in `driver.rs` is corrected here: reset keeps the per-user home disk. `/shared` is stored on the platform side.
5. Keep `ETA_RESUME_SECS = 2` and `ETA_RESTORE_SECS = 15` until they are re-measured on the production host type with a cold object-store download.

## Constraints for #184a, #184c and #185 (from architecture review)

- **Guest topology.** Option B is one VM per user, with an Xvfb + Chromium desktop for each agent (default cap of 4 active desktops). This spike ran one desktop. Memory per desktop, density per node, and CPU for software-rendered Chromium (Firecracker has no GPU or display device) gate #184a.
- **Fixed guest RAM on Firecracker.** There is no memory hotplug, so size guest RAM to the active-desktop cap at boot and reclaim with the balloon device.
- **Post-restore hook in vm-daemon.** After a hibernation of up to 30 days, several things may be stale: TCP sessions to the egress proxy, the vm-daemon mTLS stream, the guest clock, and the VM's SPIFFE SVID. The hook resyncs the clock, re-attests and refreshes the SVID, and reconnects.
- **Control channel: vsock.** Firecracker exposes vsock as a host Unix socket, so computer-runtime → vm-daemon goes over vsock. The tap then carries egress only, and the nftables rule for #185 becomes "tap → egress-proxy only, nothing inbound" (agent-computer.md §10).
- **Snapshot sensitivity.** Guest memory and the home disk hold Chromium cookies and sessions. Snapshot objects get per-user KMS encryption and their own bucket and IAM scope, not the shared bucket.
- **Version and CPU compatibility.** Pin a CPU template on the node pool. Firecracker upgrades must not strand hibernated users; a restore that fails falls back to a cold boot.
- **Operability.** The jailer, tap and nftables need root or CAP_NET_ADMIN, so the host-agent DaemonSet in #184c is privileged. Metrics and logs are scraped from the Firecracker API socket.

## Follow-up tasks (rough sizes)

- #184a Firecracker driver: process and jailer supervision, API client, snapshot create/load, compress and upload to S3. **L**
- #184b Desktop image pipeline and per-user home disk. **M**
- #184c `infra/tofu` KVM node pool and a host-agent DaemonSet in `deploy/helm`, with `infra/tofu-contract.test.ts` updated. **M**
- #185 host tap plus nftables default-deny to the Egress Proxy, and the in-VM rules. **M**
- SPIRE node attestation for `spiffe://…/vm/<vm_id>`. **M**
- Firecracker cold wake: strip zero pages from the memory file before upload (or use diff snapshots), and prototype a UFFD page server fed by the download stream. The target is a cold wake to first frame under 5 s with 4 desktops. This gates #184a. **M**
- Re-run `vm-bench-multi.sh` on a C8i or bare-metal host with a real object-store download, and with x11vnc in the guest. **S**

## Unknowns (timebox kept: about half a day)

- Restore time including a real object-store download (only estimated).
- Behaviour with more than 2 vCPU, and CPU use of 4 software-rendered desktops under load.
- Tap networking timings, which need root.
- Kata and the managed options were not run.
- Cost per active user-hour was not measured.
