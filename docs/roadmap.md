# Roadmap: planned, not built

This page lists work that is planned but not built. Each entry gives what the item is, its current state, and what it is blocked on. Built behavior is described in [architecture](architecture/overview.md).

## 1. Evals & Analytics

- **What:** An offline tier. It replays recorded tasks against new model or definition versions, and produces per-agent dashboards from read-only replicas.
- **Current state:** The eval gate and the red-team gate are removed. Tool versions are approved on insert. Nothing records eval or red-team results.
- **Blocked on:** Not stated in the docs.

## 2. Mobile Apps

- **What:** Native iOS and Android companions focused on approvals: chat by @handle, push and actionable approval notifications, background handling, and biometric confirmation for high-risk approvals.
- **Current state:** Described in the architecture overview. The docs do not record a build status.
- **Blocked on:** Not stated in the docs.

## 3. Code Tool Sandbox

- **What:** Runs each user code tool call (typed Python or TypeScript function) in its own short-lived isolated sandbox, outside the agent VM. Egress only through the Egress Proxy.
- **Current state:** The Agent & Tool Registry and the Platform API reject code tools with `tool_kind_unsupported`.
- **Blocked on:** The sandbox executor does not exist yet.

## 4. MCP servers that need a session

- **What:** Remote MCP servers that require an `initialize` handshake or a session id. The Connector Runner sends stateless Streamable-HTTP requests.
- **Current state:** The Connector Runner answers `mcp_protocol_unsupported` when such a server replies 400 or 404. The single-use Execution Token covers one POST, and the Connector Runner never answers a server-to-client request (it returns `mcp_server_request_refused`). See `services/connector-runner/README.md`.
- **Blocked on:** Not stated in the docs.

## 5. More listed connectors and provider-side revoke

- **What:** Listed connectors beyond GitHub, and revoking tokens at the provider when a connection is disconnected.
- **Current state:** Only GitHub ships. `Revoke` deletes the tokens from Vault; they are not revoked at the provider. See `services/oauth-broker/README.md`.
- **Blocked on:** Not stated in the docs.

## 6. CI Pipeline

- **What:** A CI Pipeline node in the architecture overview.
- **Current state:** The overview entry has no description yet.
- **Blocked on:** Not stated in the docs.

## 7. S1 Option B Redeem RPC

- **What:** Not described in the docs.
- **Current state:** Not built.
- **Blocked on:** Not stated in the docs.

## 8. Guard-as-Sink

- **What:** Not described in the docs.
- **Current state:** Not built.
- **Blocked on:** Not stated in the docs.
