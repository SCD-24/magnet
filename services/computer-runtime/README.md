# computer-runtime

Rust gRPC service (`magnet.computer.v1.Computer`) that owns Computer VM lifecycle and the
agent-facing shared-file RPCs.

## Shared-file RPCs (agent writes)

A guest VM daemon calls these on behalf of an agent running inside the VM. The caller identity
(SPIFFE `spiffe://…/vm/<vm_id>`) must match the request `vm_id`; the VM must be `kind=shared`, or
an isolated VM whose agent has `shared_enabled` in `computer.agent_settings` (no row means off),
and the agent must have a desktop on that VM. The setting is read live on every call, so turning
it off denies the very next call without any wake; `GetStatus.shared_enabled` and the desktop
mount (`ensure_desktop`) follow the same rule, and the `computer.vm.shared_enabled` column is
synced (version bumped) when the desktop is ensured or the VM wakes.

| RPC                 | Effect                                                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PutSharedFile`     | Validates the path, quota and 100 MiB limit; returns a presigned 5-minute PUT URL (and GET URL if the content already exists).                                                                                     |
| `CommitSharedFile`  | After the upload, HEAD-checks the object, upserts the `computer.shared_file` row (`last_actor = agent:<id>`) and appends one `shared_file.written` event. `expected_version` makes a stale write a no-op conflict. |
| `MoveSharedFile`    | Renames a file; one `shared_file.moved` event.                                                                                                                                                                     |
| `DeleteSharedFile`  | Soft-deletes a file; one `shared_file.deleted` event.                                                                                                                                                              |
| `ListSharedChanges` | Files changed since a cursor, with presigned GET URLs.                                                                                                                                                             |

Every mutation is one transaction as the `computer_service` role (row-level security applies) that
updates the row and appends a single event with source `agent:<agent_id>` and trust `untrusted`.
A per-user advisory lock serialises quota checks. Path rules mirror `packages/db/src/shared-path.ts`;
both suites read `packages/db/src/shared-path-vectors.json`.

Object keys are `shared/<user_id>/<sha256>`; presigned URLs are computed offline (SigV4).

## Computer settings and VM placement (issue #224)

computer-runtime owns `computer.agent_settings` (`GetComputerSettings` / `UpdateComputerSettings`
with `expected_version`; a stale write is a version conflict carrying the current settings). A
successful update appends one `computer.settings_changed` event (trust `system`, source
`computer-runtime`). Lifecycle RPCs take `(user_id, agent_id)` only: the VM placement (shared vs
isolated, `shared_enabled`) is resolved here from the stored settings. The removed `kind` request
field is reserved in the proto, so callers cannot override placement. platform-api proxies the
REST settings routes to these RPCs and holds no write grants on `computer.agent_settings`
(migration `0042_computer_settings_owner.sql`).

## Configuration

| Variable                          | Default    | Purpose                                   |
| --------------------------------- | ---------- | ----------------------------------------- |
| `SHARED_FILES_S3_ENDPOINT`        | required   | MinIO/S3 endpoint the runtime reaches     |
| `SHARED_FILES_S3_PUBLIC_ENDPOINT` | endpoint   | Host used in presigned URLs handed to VMs |
| `SHARED_FILES_S3_ACCESS_KEY`      | required   | Access key                                |
| `SHARED_FILES_S3_SECRET_KEY`      | required   | Secret key                                |
| `SHARED_FILES_S3_BUCKET`          | see config | Bucket                                    |
| `SHARED_FILES_S3_REGION`          | see config | SigV4 region                              |
| `SHARED_FILES_QUOTA_BYTES`        | 5 GiB      | Per-user total shared bytes               |
