# Roadmap: planned, not built

This page lists work that is planned but not built. Each entry gives what the item is and its current state, and what it is blocked on when something blocks it. Built behavior is described in [architecture](architecture/overview.md). The order is not a priority, and no entry has a date.

## 1. Evals & Analytics

- **What:** An offline tier. It replays recorded tasks against new model or definition versions, and produces per-agent dashboards from read-only replicas.
- **Current state:** The eval gate and the red-team gate are removed. Tool versions are approved on insert. Nothing records eval or red-team results. The [Usage page](../README.md#also-in-the-app) shows model calls, tokens and cost, which is not this tier.

## 2. Mobile Apps

- **What:** Native iOS and Android companions focused on approvals: chat by @handle, push and actionable approval notifications, background handling, and biometric confirmation for high-risk approvals.
- **Current state:** Not built. The only app in `apps/` is the web app, a PWA.

## 3. Code Tool Sandbox

- **What:** Runs each user code tool call (typed Python or TypeScript function) in its own short-lived isolated sandbox, outside the agent VM. Egress only through the Egress Proxy.
- **Current state:** The Agent & Tool Registry and the Platform API reject code tools with `tool_kind_unsupported`.
- **Blocked on:** The sandbox executor does not exist yet.

## 4. MCP servers that need a session

- **What:** Remote MCP servers that require an `initialize` handshake or a session id. The Connector Runner sends stateless Streamable-HTTP requests.
- **Current state:** The Connector Runner answers `mcp_protocol_unsupported` when such a server replies 400 or 404. The single-use Execution Token covers one POST, and the Connector Runner never answers a server-to-client request (it returns `mcp_server_request_refused`). See `services/connector-runner/README.md`.

## 5. More listed connectors and provider-side revoke

- **What:** Listed connectors beyond GitHub, and revoking tokens at the provider when a connection is disconnected.
- **Current state:** Only GitHub ships. `Revoke` deletes the tokens from Vault; they are not revoked at the provider. See `services/oauth-broker/README.md`.

## 6. Hibernate and restore through object storage

- **What:** Upload a hibernated VM's snapshot to object storage and restore it by streaming it into a userfaultfd page server ([#6](https://github.com/SCD-24/magnet/issues/6)).
- **Current state:** The Firecracker driver hibernates and restores on the VM server, and archives to a cold-storage directory. Page server code exists (`services/computer-runtime/src/driver/firecracker/uffd.rs`), but the driver does not use it.
- **Blocked on:** A KVM host, a passing run of the suite in item 7 on it, and scheduling. Scheduling this item also brings in per-user encrypted snapshot storage.

## 7. KVM-host integration suite

- **What:** A repeatable suite that runs the Firecracker VM lifecycle end to end, with timing checks ([#9](https://github.com/SCD-24/magnet/issues/9)).
- **Current state:** A driver contract test exists behind the `firecracker-it` feature (`services/computer-runtime/tests/driver_firecracker.rs`). No GitHub Actions workflow runs it.
- **Blocked on:** A KVM host.

## 8. KVM node pool and host agent on Kubernetes

- **What:** A KVM node pool in `infra/tofu` and a privileged host-agent DaemonSet, so that VMs can run on more than one server ([#12](https://github.com/SCD-24/magnet/issues/12)).
- **Current state:** Not built. With one VM server, `computer-runtime` runs the VMs itself and needs no host agent.
- **Blocked on:** An AWS staging account, which is planned but parked, and per-user encrypted snapshot storage, which must ship before any cloud deployment. Multi-server work also waits for item 6 and the first staging install in item 9, unless one server's capacity becomes the limit first.

## 9. Verify the cloud path and bump the guest kernel

- **What:** Install the cloud path on a real staging cluster for the first time, set the Keycloak trusted proxy addresses for the SaaS deploy, and update the Firecracker guest kernel ([#22](https://github.com/SCD-24/magnet/issues/22)).
- **Current state:** The OpenTofu cluster module installs Traefik, which replaced the retired ingress-nginx. The cloud path has not been installed on a real cluster. The agent VM image uses kernel 6.1.155.
- **Blocked on:** For the staging install, an AWS staging account, which is planned but parked, and per-user encrypted snapshot storage: no hosted, multi-tenant or cloud deployment is allowed until it ships, and a staging install counts as one. For the kernel update, a real VM boot to check it.
