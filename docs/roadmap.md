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
- **Current state:** The Tool & MCP Registry and the Platform API reject code tools with `tool_kind_unsupported`.
- **Blocked on:** The sandbox executor does not exist yet.

## 4. User MCP Servers

- **What:** Remote Streamable-HTTP MCP servers registered by users. The platform connects to them only from the Connector Runner through the Egress Proxy.
- **Current state:** The registry rejects MCP server registration with `tool_kind_unsupported`.
- **Blocked on:** Not stated in the docs.

## 5. OAuth Broker

- **What:** Runs OAuth consent flows at the narrowest scope the user picks, stores refresh tokens in the vault, mints short-lived access tokens per call, and revokes on disconnect.
- **Current state:** Described in the architecture overview. The docs do not record a build status.
- **Blocked on:** Not stated in the docs.

## 6. CI Pipeline

- **What:** A CI Pipeline node in the architecture overview.
- **Current state:** The overview entry has no description yet.
- **Blocked on:** Not stated in the docs.

## 7. Agent Brain

- **What:** Not described in the docs.
- **Current state:** Design on hold.
- **Blocked on:** The design is on hold. The docs give no further reason.

## 8. S1 Option B Redeem RPC

- **What:** Not described in the docs.
- **Current state:** Not built.
- **Blocked on:** Not stated in the docs.

## 9. Guard-as-Sink

- **What:** Not described in the docs.
- **Current state:** Not built.
- **Blocked on:** Not stated in the docs.
