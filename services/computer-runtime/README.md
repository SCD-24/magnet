# computer-runtime

Rust gRPC service (`computer.v1.Computer`, `proto/computer/v1/computer.proto`) that owns Computer VM
lifecycle, the input lock, the desktop stream, action execution and the agent-facing shared-file RPCs.
Every call is mTLS; the caller's SPIFFE id (`spiffe://magnet.local/<workload>`) is checked per RPC:
`/platform-api` and `/agent-runtime` for lifecycle, settings, control and stream; `/agent-worker` for
`ExecuteComputerAction` and `ExecuteFileAction`; `/vm/<vm_id>` for the shared-file RPCs. Anyone else
gets `PERMISSION_DENIED` (`caller_not_allowed`).

## Lifecycle

`EnsureRunning`, `GetStatus`, `Sleep` and `Reset` take `(user_id, agent_id)`. The state machine is
STARTING, RUNNING, PAUSED, HIBERNATED, ARCHIVED, FAILED (`machine.rs`; `lifecycle.rs` drives it). The idle loop (`idle.rs`)
pauses a RUNNING VM after 10 min, hibernates after 2 h and archives after 30 days of idleness. Only the
in-memory fake VM driver exists; `VM_DRIVER` set to a real driver refuses to start (#184). `GetStatus`
returns the VM state, restore path, `eta_seconds`, the live `shared_enabled`, and the agent's input lock
(`lock`, `lock_version`; `AGENT` at version 0 when it never changed).

## Actions

`ExecuteComputerAction` reads the input lock, then re-checks and claims the Policy Guard decision in one
transaction (unexpired ALLOW, matching ids and tool_ref, recomputed Action Hash, not executed before; a
user-held lock from the earlier read also refuses), wakes the VM and desktop itself, then forwards the
input to the VM daemon, which checks the lock again. A refusal at the claim appends
`computer.action_refused`; after a claim the call appends `computer.action_executed`, or
`computer.action_refused` with reason `execution_failed` (never the arguments). A temporary failure
(`UNAVAILABLE`) while waking the VM or desktop, before the input is sent, instead releases the claim
with reason `execution_retryable`, so the same request may retry. When the end of an execution cannot
be recorded, the call answers `INTERNAL` (`audit_not_recorded`), never success. Checks before the claim
append nothing: `PERMISSION_DENIED`, a non-ULID id, `arguments_not_canonical_json`,
`unsupported_action`, `actions_unavailable` and `files_unavailable`. A replay appends nothing either.
The decision is valid for `COMPUTER_DECISION_TTL_SECS` (default 60). `ExecuteFileAction` is described
below.

## Control

`GetControl` reads the per-agent input lock (`control.rs`, table `computer.control_lock`).
`AcquireControl`, `ReleaseControl` and `RequestControl` move it. `AcquireControl` and `ReleaseControl`
take `expected_version`, and a stale version is `ABORTED` (`lock_conflict`); `RequestControl` takes none.
A background loop scans every 5 s for expiry and idle warnings.

## Streaming

`OpenStream` is a bidirectional stream relaying the agent desktop's RFB bytes through the VM daemon.
The first client message names the desktop; later ones carry bytes. Client input is not filtered here;
the caller (platform-api gateway) does that.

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
| `PutSharedFile`     | Validates the path, quota and 100 MiB limit; returns a presigned 5-minute PUT URL, `object_key` and `expires_at` (no GET URL); changes nothing in the database.                                                    |
| `CommitSharedFile`  | After the upload, HEAD-checks the object, upserts the `computer.shared_file` row (`last_actor = agent:<id>`) and appends one `shared_file.written` event. `expected_version` makes a stale write a no-op conflict. |
| `MoveSharedFile`    | Renames a file; one `shared_file.moved` event.                                                                                                                                                                     |
| `DeleteSharedFile`  | Deletes the file's row (no soft delete); one `shared_file.deleted` event.                                                                                                                                          |
| `ListSharedChanges` | Files changed since a cursor, with presigned GET URLs.                                                                                                                                                             |

Every mutation is one transaction as the `computer_service` role (row-level security applies) that
updates the row and appends a single event with source `agent:<agent_id>` and trust `untrusted`.
A per-user advisory lock serialises quota checks. Path rules mirror `packages/db/src/shared-path.ts`;
both suites read `packages/db/src/shared-path-vectors.json`.

Object keys are `shared/<user_id>/<agent_id>/<sha256>`; presigned URLs are computed offline (SigV4).
Upload URLs sign `content-length;host;x-amz-content-sha256` with the declared hash as payload hash,
so the store accepts only that exact body.

## Agent file tool (`ExecuteFileAction`, issue #331)

`ExecuteFileAction` runs the `files@1` tool (`read`, `list`, `write`, `delete`) on the agent's own
folder `agents/<agent_id>/` of the user's shared folder. Only the agent worker may call it. The
decision is re-checked exactly as for `ExecuteComputerAction` (same refusal reasons, claim and
audit events, and the same refusal while the user holds the input lock), but no VM is needed.
Paths are relative to the agent's folder;
anything that leaves it (`..`, absolute, encoded or backslash forms, another agent's folder) is
the expected failure `path_outside_agent_folder`.

- Caps: a write is at most 256 KiB (`too_large`), an agent keeps at most `FILES_AGENT_QUOTA_BYTES`
  under its folder and the user at most `SHARED_FILES_QUOTA_BYTES` overall (`quota_exceeded`).
  Both quotas are checked under the same per-user advisory lock (`shared_file_quota:<user_id>`) as
  the platform API's `putSharedFile` and the VM write RPCs, so concurrent writers never exceed them.
- Expected failures (`not_found`, `version_conflict`, `quota_exceeded`, `too_large`, `not_text`,
  `path_outside_agent_folder`) come back as `{"error": code}` results; the decision is consumed.
  A backend failure releases the claim instead, so the same request may retry.
- Every change appends `shared_file.created`, `.updated` or `.deleted` with source `agent:<id>`,
  trust `untrusted` and a payload of `{path, version, size_bytes, sha256}` (never content).
- Content is stored through internal presigned PUT/GET URLs. Without `SHARED_FILES_S3_*` the RPC
  answers `UNAVAILABLE` (`files_unavailable`) before anything is claimed.
- A replayed decision answers `already_executed` with the recorded summary and writes nothing.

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

| Variable                          | Default       | Purpose                                                                         |
| --------------------------------- | ------------- | ------------------------------------------------------------------------------- |
| `DATABASE_URL`                    | required      | Postgres connection string                                                      |
| `PORT`                            | 4240          | Health HTTP port                                                                |
| `GRPC_PORT`                       | 4241          | mTLS gRPC port                                                                  |
| `LOG_LEVEL`                       | info          | Log level                                                                       |
| `COMPUTER_TLS_CERT`               | required      | PEM file: this service's SPIFFE certificate                                     |
| `COMPUTER_TLS_KEY`                | required      | PEM file: private key                                                           |
| `COMPUTER_TLS_BUNDLE`             | required      | PEM file: trust bundle for peers (also used toward the VM daemon)               |
| `COMPUTER_DECISION_TTL_SECS`      | 60            | Seconds an ALLOW decision may be executed after it was made                     |
| `VM_DRIVER`                       | fake          | Hypervisor driver; only `fake` runs, `firecracker` is refused until #184        |
| `VM_IMAGE_VERSION`                | base-1        | Image new and reset VMs boot from                                               |
| `VM_DAEMON_URL_TEMPLATE`          | unset         | VM daemon gRPC URL with `{vm_id}`; unset uses in-memory fake desktops           |
| `VM_DAEMON_TLS_DOMAIN`            | vm-daemon     | Server name the VM daemon's certificate must carry                              |
| `IDLE_PAUSE_AFTER_SECS`           | 600           | Idle time until RUNNING becomes PAUSED                                          |
| `IDLE_HIBERNATE_AFTER_SECS`       | 7200          | Idle time until PAUSED becomes HIBERNATED                                       |
| `IDLE_ARCHIVE_AFTER_SECS`         | 2592000       | Idle time until HIBERNATED becomes ARCHIVED                                     |
| `IDLE_SCAN_INTERVAL_SECS`         | 30            | Seconds between idle scans                                                      |
| `SHARED_FILES_S3_ENDPOINT`        | unset         | MinIO/S3 endpoint; endpoint, access key and secret key are all set or all unset |
| `SHARED_FILES_S3_PUBLIC_ENDPOINT` | endpoint      | Host used in presigned URLs handed to VMs                                       |
| `SHARED_FILES_S3_ACCESS_KEY`      | unset         | Access key                                                                      |
| `SHARED_FILES_S3_SECRET_KEY`      | unset         | Secret key                                                                      |
| `SHARED_FILES_S3_BUCKET`          | magnet-shared | Bucket                                                                          |
| `SHARED_FILES_S3_REGION`          | us-east-1     | SigV4 region                                                                    |
| `SHARED_FILES_QUOTA_BYTES`        | 5 GiB         | Per-user total shared bytes                                                     |
| `FILES_AGENT_QUOTA_BYTES`         | 100 MiB       | Bytes one agent may keep in its folder                                          |

Without the `SHARED_FILES_S3_*` trio, `PutSharedFile`, `CommitSharedFile` and `ListSharedChanges`
answer `UNAVAILABLE` (`shared_files_unavailable`) after their validation and authorization checks;
`MoveSharedFile` and `DeleteSharedFile` still change the rows. `COMPUTER_DECISION_TTL_SECS`, the
`IDLE_*` values and both quotas must be numbers greater than zero, or the service refuses to start. `PORT` and `GRPC_PORT` fall back to their defaults when unparsable.
