<!-- generated:start file:system-map -->
# System Map

```mermaid
graph TD
    agent-orchestrator["Agent Runtime <br/> <small>(BACKEND)</small>"]
    agent-registry["Agent Registry <br/> <small>(BACKEND)</small>"]
    agent-worker["Agent Instances & Ephemeral Workers <br/> <small>(BACKEND)</small>"]
    artifact-store["Files & Artifacts <br/> <small>(STORAGE)</small>"]
    channel-gateway["Channel Gateway <br/> <small>(GATEWAY)</small>"]
    computer-runtime["Agent VMs <br/> <small>(CUSTOM)</small>"]
    connected-apps["External APIs <br/> <small>(CUSTOM)</small>"]
    connector-runner["Connector Runner <br/> <small>(BACKEND)</small>"]
    egress-proxy["Egress Proxy <br/> <small>(GATEWAY)</small>"]
    event-ingestion["Event Ingestion API <br/> <small>(GATEWAY)</small>"]
    identity-provider["Identity Provider <br/> <small>(GATEWAY)</small>"]
    llm-providers["Hosted LLM Providers <br/> <small>(CUSTOM)</small>"]
    memory-engine["Memory & Context Engine <br/> <small>(BACKEND)</small>"]
    model-gateway["Model Gateway <br/> <small>(BACKEND)</small>"]
    oauth-broker["OAuth Broker <br/> <small>(BACKEND)</small>"]
    operational-store["Postgres <br/> <small>(DATABASE)</small>"]
    platform-api["Platform API <br/> <small>(BACKEND)</small>"]
    policy-engine["Policy Guard <br/> <small>(BACKEND)</small>"]
    secrets-vault["Secrets Vault <br/> <small>(STORAGE)</small>"]
    task-scheduler["Task Scheduler <br/> <small>(BACKEND)</small>"]
    temporal["Temporal <br/> <small>(QUEUE)</small>"]
    tool-mcp-registry["Tool & MCP Registry <br/> <small>(BACKEND)</small>"]
    web-app["Web App <br/> <small>(FRONTEND)</small>"]
    agent-orchestrator -->|gRPC (load pinned definition; notification routes & prefs)| agent-registry
    agent-orchestrator -->|Task dispatch| agent-worker
    agent-orchestrator -->|HTTPS mTLS (replies, approval prompts, notification digests)| channel-gateway
    agent-orchestrator -->|gRPC mTLS (GetComputerSettings: agent placement for the run context)| computer-runtime
    agent-orchestrator -->|gRPC (context build)| memory-engine
    agent-orchestrator -->|gRPC (relevance / planning)| model-gateway
    agent-orchestrator -->|SQL (tasks, checkpoints, leases, insert-only agent_message; no write to approvals, grants or rules) · event_log: Subscribe / append (task.* system events; untrusted agent.message events, RLS-restricted)| operational-store
    agent-orchestrator -->|communicates| policy-engine
    agent-orchestrator -->|Temporal SDK (workflows, child workflows, timers)| temporal
    agent-orchestrator -->|communicates| tool-mcp-registry
    agent-registry -->|SQL (registry schema; policy grants and registry-default per-action tool rules; read tools.tool / tool_version risk classes)| operational-store
    agent-worker -->|gRPC mTLS (ExecuteComputerAction, ExecuteFileAction; a fresh computer action returns size-capped result + content_type, treated as untrusted; replay returns the redacted summary only)| computer-runtime
    agent-worker -->|gRPC (model calls)| model-gateway
    agent-worker -->|SQL (checkpoints; read and insert runtime.user_secret pending requests via agent_worker_secrets, metadata only; read runtime.room / runtime.room_member and execute registry.room_author_handles via agent_worker_rooms, read-only) · event_log: SQL append (step events and room posts as agent.reply; role-restricted); execute event_log.room_post_count (per-task post cap count) · Interaction History: SQL| operational-store
    agent-worker -->|HTTPS mTLS (agent routine mutations; SPIFFE agent-worker only)| platform-api
    agent-worker -->|gRPC / protobuf (action request, gate mode read; TS→Rust trust boundary)| policy-engine
    agent-worker -->|Temporal activities| temporal
    channel-gateway -->|gRPC mTLS (ChannelLinks: sender resolution, link codes, conversation threads, destination checks)| agent-registry
    channel-gateway -->|HTTPS mTLS (verified channel messages)| event-ingestion
    channel-gateway -->|gRPC mTLS (DecideChannelApproval; Slack/Teams ≤ write_reversible, SMS/email read only)| policy-engine
    computer-runtime -->|communicates| artifact-store
    computer-runtime -->|mTLS (SPIFFE computer-runtime to egress-proxy) over the vsock relay with MAGNET-VM preamble (v2 names the owner user id) and an optional MAGNET-AGENT line naming the agent or system traffic; TLS interception and credential injection for hosts with a user secret, opaque tunnel otherwise| egress-proxy
    computer-runtime -->|SQL (computer schema: vm, desktop, approved_package, package_offer, vm_program_owner); read of runtime.task and registry.agent status via SECURITY DEFINER computer.task_source_attachments, computer.agent_has_unfinished_task and computer.agent_programs_should_stop only · event_log: SQL append (computer.state_changed, computer.deleted, computer.package_offer_opened, computer.packages_reinstalled, computer.packages_reinstall_failed; shared_file.* audit events with source agent:*; role-restricted, RLS-restricted); SQL read of message.received attachments via SECURITY DEFINER computer.task_source_attachments only| operational-store
    connector-runner -->|HTTPS (proxied)| egress-proxy
    egress-proxy -->|HTTPS| connected-apps
    egress-proxy -->|gRPC mTLS (CheckEgress, RaiseEgressApproval; read only when EGRESS_VM_GATE_MODE is shadow or enforce)| policy-engine
    egress-proxy -->|Credential read (injection)| secrets-vault
    event-ingestion -->|gRPC (resolve OIDC subject to user_id)| agent-registry
    event-ingestion -->|event_log: SQL append| operational-store
    memory-engine -->|SQL (brain schema; shadow job) · event_log: SQL (read) · Interaction History: SQL (read) · Identity & Memory: SQL| operational-store
    model-gateway -->|HTTPS (authenticated)| llm-providers
    model-gateway -->|Per-user credential read/write (secret/users/<uid>/llm/*, creds/user.*, hosts/*)| secrets-vault
    oauth-broker -->|HTTPS (OAuth 2.0 token endpoint: authorization-code + PKCE exchange, refresh_token grant)| connected-apps
    oauth-broker -->|HTTPS (Vault KV v2, write/delete)| secrets-vault
    oauth-broker -->|gRPC (revocation removes tools)| tool-mcp-registry
    platform-api -->|gRPC (agent CRUD, definitions, deploys, channel links, notification prefs, tool permissions)| agent-registry
    platform-api -->|HTTPS (S3 API, SigV4; shared files PUT/GET/DELETE)| artifact-store
    platform-api -->|gRPC mTLS (status, control, settings, EnsureRunning, OpenStream RFB relay)| computer-runtime
    platform-api -->|gRPC (list / correct / delete memory)| memory-engine
    platform-api -->|gRPC (ListModels per user; ProviderConnections, platform-api peer only)| model-gateway
    platform-api -->|gRPC mTLS (PutApiKey, DeleteCredential)| oauth-broker
    platform-api -->|SQL read (task board; RLS by user_id); SQL read/write scheduling.routine (routines CRUD; RLS by user_id); SQL write runtime.room / runtime.room_member via platform_api_rooms (rooms; RLS by user_id) · event_log: SQL read / LISTEN (live stream, user-scoped); SQL append (shared_file.* audit events and room.pause_resumed only; role-restricted)| operational-store
    platform-api -->|gRPC (approval decisions, policy rules; gate settings: mode, switches, allowlist, bundles, run grants)| policy-engine
    platform-api -->|gRPC (tool & MCP registration)| tool-mcp-registry
    policy-engine -->|gRPC (grants & principals)| agent-registry
    policy-engine -->|Execution Token (planned: Ed25519, issued by Policy Guard, carried by agent-worker; no direct call)| computer-runtime
    policy-engine -->|gRPC (authorized action + Execution Token)| connector-runner
    policy-engine -->|Signed Execution Token (Ed25519; agent, action hash, destination, credential handle, expiry) + key distribution| egress-proxy
    policy-engine -->|gRPC (intent judge, dedicated quota; guard fails closed)| model-gateway
    policy-engine -->|SQL (sole writer: approval, policy_decision, execution_token; writes policy_rule, except agent-scoped ask/deny tool rules owned by Agent Registry)| operational-store
    policy-engine -->|Temporal client (signal approval resolved; start guard-approved delegation / handoff child workflow)| temporal
    policy-engine -->|gRPC (risk classes)| tool-mcp-registry
    task-scheduler -->|gRPC (crons, event filters per pinned definition)| agent-registry
    task-scheduler -->|SQL (triggers; INSERT runtime.task on fire) · event_log: SQL subscribe (webhook events) / append (trigger.fired, task.created)| operational-store
    task-scheduler -->|Temporal client (start task workflow, mode normal \| proactive)| temporal
    tool-mcp-registry -->|SQL| operational-store
    tool-mcp-registry -->|gRPC (IntrospectMcpServer; MCP tools/list via Guard)| policy-engine
    web-app -->|HTTPS / WebSocket| event-ingestion
    web-app -->|OIDC (login, step-up)| identity-provider
    web-app -->|HTTPS / WebSocket (OIDC bearer)| platform-api
```

## Components

- [Agent Runtime](overview.md) (`agent-orchestrator`, backend)
- [Agent Registry](overview.md) (`agent-registry`, backend)
- [Agent Instances & Ephemeral Workers](overview.md) (`agent-worker`, backend)
- [Files & Artifacts](overview.md) (`artifact-store`, storage)
- [Channel Gateway](overview.md) (`channel-gateway`, gateway)
- [Agent VMs](overview.md) (`computer-runtime`, custom)
- [External APIs](overview.md) (`connected-apps`, custom)
- [Connector Runner](overview.md) (`connector-runner`, backend)
- [Egress Proxy](overview.md) (`egress-proxy`, gateway)
- [Event Ingestion API](overview.md) (`event-ingestion`, gateway)
- [Identity Provider](overview.md) (`identity-provider`, gateway)
- [Hosted LLM Providers](overview.md) (`llm-providers`, custom)
- [Memory & Context Engine](overview.md) (`memory-engine`, backend)
- [Model Gateway](overview.md) (`model-gateway`, backend)
- [OAuth Broker](overview.md) (`oauth-broker`, backend)
- [Postgres](overview.md) (`operational-store`, database)
- [Platform API](overview.md) (`platform-api`, backend)
- [Policy Guard](overview.md) (`policy-engine`, backend)
- [Secrets Vault](overview.md) (`secrets-vault`, storage)
- [Task Scheduler](overview.md) (`task-scheduler`, backend)
- [Temporal](overview.md) (`temporal`, queue)
- [Tool & MCP Registry](overview.md) (`tool-mcp-registry`, backend)
- [Web App](overview.md) (`web-app`, frontend)

## Interactions

- [agent-orchestrator → agent-registry](interactions/agent-orchestrator--agent-registry.md) via `gRPC (load pinned definition; notification routes & prefs)`
- [agent-orchestrator → agent-worker](interactions/agent-orchestrator--agent-worker.md) via `Task dispatch`
- [agent-orchestrator → channel-gateway](interactions/agent-orchestrator--channel-gateway.md) via `HTTPS mTLS (replies, approval prompts, notification digests)`
- [agent-orchestrator → computer-runtime](interactions/agent-orchestrator--computer-runtime.md) via `gRPC mTLS (GetComputerSettings: agent placement for the run context)`
- [agent-orchestrator → memory-engine](interactions/agent-orchestrator--memory-engine.md) via `gRPC (context build)`
- [agent-orchestrator → model-gateway](interactions/agent-orchestrator--model-gateway.md) via `gRPC (relevance / planning)`
- [agent-orchestrator → operational-store](interactions/agent-orchestrator--operational-store.md) via `SQL (tasks, checkpoints, leases, insert-only agent_message; no write to approvals, grants or rules) · event_log: Subscribe / append (task.* system events; untrusted agent.message events, RLS-restricted)`
- [agent-orchestrator → policy-engine](interactions/agent-orchestrator--policy-engine.md) via `communicates`
- [agent-orchestrator → temporal](interactions/agent-orchestrator--temporal.md) via `Temporal SDK (workflows, child workflows, timers)`
- [agent-orchestrator → tool-mcp-registry](interactions/agent-orchestrator--tool-mcp-registry.md) via `communicates`
- [agent-registry → operational-store](interactions/agent-registry--operational-store.md) via `SQL (registry schema; policy grants and registry-default per-action tool rules; read tools.tool / tool_version risk classes)`
- [agent-worker → computer-runtime](interactions/agent-worker--computer-runtime.md) via `gRPC mTLS (ExecuteComputerAction, ExecuteFileAction; a fresh computer action returns size-capped result + content_type, treated as untrusted; replay returns the redacted summary only)`
- [agent-worker → model-gateway](interactions/agent-worker--model-gateway.md) via `gRPC (model calls)`
- [agent-worker → operational-store](interactions/agent-worker--operational-store.md) via `SQL (checkpoints; read and insert runtime.user_secret pending requests via agent_worker_secrets, metadata only; read runtime.room / runtime.room_member and execute registry.room_author_handles via agent_worker_rooms, read-only) · event_log: SQL append (step events and room posts as agent.reply; role-restricted); execute event_log.room_post_count (per-task post cap count) · Interaction History: SQL`
- [agent-worker → platform-api](interactions/agent-worker--platform-api.md) via `HTTPS mTLS (agent routine mutations; SPIFFE agent-worker only)`
- [agent-worker → policy-engine](interactions/agent-worker--policy-engine.md) via `gRPC / protobuf (action request, gate mode read; TS→Rust trust boundary)`
- [agent-worker → temporal](interactions/agent-worker--temporal.md) via `Temporal activities`
- [channel-gateway → agent-registry](interactions/channel-gateway--agent-registry.md) via `gRPC mTLS (ChannelLinks: sender resolution, link codes, conversation threads, destination checks)`
- [channel-gateway → event-ingestion](interactions/channel-gateway--event-ingestion.md) via `HTTPS mTLS (verified channel messages)`
- [channel-gateway → policy-engine](interactions/channel-gateway--policy-engine.md) via `gRPC mTLS (DecideChannelApproval; Slack/Teams ≤ write_reversible, SMS/email read only)`
- [computer-runtime → artifact-store](interactions/computer-runtime--artifact-store.md) via `communicates`
- [computer-runtime → egress-proxy](interactions/computer-runtime--egress-proxy.md) via `mTLS (SPIFFE computer-runtime to egress-proxy) over the vsock relay with MAGNET-VM preamble (v2 names the owner user id) and an optional MAGNET-AGENT line naming the agent or system traffic; TLS interception and credential injection for hosts with a user secret, opaque tunnel otherwise`
- [computer-runtime → operational-store](interactions/computer-runtime--operational-store.md) via `SQL (computer schema: vm, desktop, approved_package, package_offer, vm_program_owner); read of runtime.task and registry.agent status via SECURITY DEFINER computer.task_source_attachments, computer.agent_has_unfinished_task and computer.agent_programs_should_stop only · event_log: SQL append (computer.state_changed, computer.deleted, computer.package_offer_opened, computer.packages_reinstalled, computer.packages_reinstall_failed; shared_file.* audit events with source agent:*; role-restricted, RLS-restricted); SQL read of message.received attachments via SECURITY DEFINER computer.task_source_attachments only`
- [connector-runner → egress-proxy](interactions/connector-runner--egress-proxy.md) via `HTTPS (proxied)`
- [egress-proxy → connected-apps](interactions/egress-proxy--connected-apps.md) via `HTTPS`
- [egress-proxy → policy-engine](interactions/egress-proxy--policy-engine.md) via `gRPC mTLS (CheckEgress, RaiseEgressApproval; read only when EGRESS_VM_GATE_MODE is shadow or enforce)`
- [egress-proxy → secrets-vault](interactions/egress-proxy--secrets-vault.md) via `Credential read (injection)`
- [event-ingestion → agent-registry](interactions/event-ingestion--agent-registry.md) via `gRPC (resolve OIDC subject to user_id)`
- [event-ingestion → operational-store](interactions/event-ingestion--operational-store.md) via `event_log: SQL append`
- [memory-engine → operational-store](interactions/memory-engine--operational-store.md) via `SQL (brain schema; shadow job) · event_log: SQL (read) · Interaction History: SQL (read) · Identity & Memory: SQL`
- [model-gateway → llm-providers](interactions/model-gateway--llm-providers.md) via `HTTPS (authenticated)`
- [model-gateway → secrets-vault](interactions/model-gateway--secrets-vault.md) via `Per-user credential read/write (secret/users/<uid>/llm/*, creds/user.*, hosts/*)`
- [oauth-broker → connected-apps](interactions/oauth-broker--connected-apps.md) via `HTTPS (OAuth 2.0 token endpoint: authorization-code + PKCE exchange, refresh_token grant)`
- [oauth-broker → secrets-vault](interactions/oauth-broker--secrets-vault.md) via `HTTPS (Vault KV v2, write/delete)`
- [oauth-broker → tool-mcp-registry](interactions/oauth-broker--tool-mcp-registry.md) via `gRPC (revocation removes tools)`
- [platform-api → agent-registry](interactions/platform-api--agent-registry.md) via `gRPC (agent CRUD, definitions, deploys, channel links, notification prefs, tool permissions)`
- [platform-api → artifact-store](interactions/platform-api--artifact-store.md) via `HTTPS (S3 API, SigV4; shared files PUT/GET/DELETE)`
- [platform-api → computer-runtime](interactions/platform-api--computer-runtime.md) via `gRPC mTLS (status, control, settings, EnsureRunning, OpenStream RFB relay)`
- [platform-api → memory-engine](interactions/platform-api--memory-engine.md) via `gRPC (list / correct / delete memory)`
- [platform-api → model-gateway](interactions/platform-api--model-gateway.md) via `gRPC (ListModels per user; ProviderConnections, platform-api peer only)`
- [platform-api → oauth-broker](interactions/platform-api--oauth-broker.md) via `gRPC mTLS (PutApiKey, DeleteCredential)`
- [platform-api → operational-store](interactions/platform-api--operational-store.md) via `SQL read (task board; RLS by user_id); SQL read/write scheduling.routine (routines CRUD; RLS by user_id); SQL write runtime.room / runtime.room_member via platform_api_rooms (rooms; RLS by user_id) · event_log: SQL read / LISTEN (live stream, user-scoped); SQL append (shared_file.* audit events and room.pause_resumed only; role-restricted)`
- [platform-api → policy-engine](interactions/platform-api--policy-engine.md) via `gRPC (approval decisions, policy rules; gate settings: mode, switches, allowlist, bundles, run grants)`
- [platform-api → tool-mcp-registry](interactions/platform-api--tool-mcp-registry.md) via `gRPC (tool & MCP registration)`
- [policy-engine → agent-registry](interactions/policy-engine--agent-registry.md) via `gRPC (grants & principals)`
- [policy-engine → computer-runtime](interactions/policy-engine--computer-runtime.md) via `Execution Token (planned: Ed25519, issued by Policy Guard, carried by agent-worker; no direct call)`
- [policy-engine → connector-runner](interactions/policy-engine--connector-runner.md) via `gRPC (authorized action + Execution Token)`
- [policy-engine → egress-proxy](interactions/policy-engine--egress-proxy.md) via `Signed Execution Token (Ed25519; agent, action hash, destination, credential handle, expiry) + key distribution`
- [policy-engine → model-gateway](interactions/policy-engine--model-gateway.md) via `gRPC (intent judge, dedicated quota; guard fails closed)`
- [policy-engine → operational-store](interactions/policy-engine--operational-store.md) via `SQL (sole writer: approval, policy_decision, execution_token; writes policy_rule, except agent-scoped ask/deny tool rules owned by Agent Registry)`
- [policy-engine → temporal](interactions/policy-engine--temporal.md) via `Temporal client (signal approval resolved; start guard-approved delegation / handoff child workflow)`
- [policy-engine → tool-mcp-registry](interactions/policy-engine--tool-mcp-registry.md) via `gRPC (risk classes)`
- [task-scheduler → agent-registry](interactions/task-scheduler--agent-registry.md) via `gRPC (crons, event filters per pinned definition)`
- [task-scheduler → operational-store](interactions/task-scheduler--operational-store.md) via `SQL (triggers; INSERT runtime.task on fire) · event_log: SQL subscribe (webhook events) / append (trigger.fired, task.created)`
- [task-scheduler → temporal](interactions/task-scheduler--temporal.md) via `Temporal client (start task workflow, mode normal | proactive)`
- [tool-mcp-registry → operational-store](interactions/tool-mcp-registry--operational-store.md) via `SQL`
- [tool-mcp-registry → policy-engine](interactions/tool-mcp-registry--policy-engine.md) via `gRPC (IntrospectMcpServer; MCP tools/list via Guard)`
- [web-app → event-ingestion](interactions/web-app--event-ingestion.md) via `HTTPS / WebSocket`
- [web-app → identity-provider](interactions/web-app--identity-provider.md) via `OIDC (login, step-up)`
- [web-app → platform-api](interactions/web-app--platform-api.md) via `HTTPS / WebSocket (OIDC bearer)`

## Groups

- [Trusted Control Plane (TypeScript)](groups/agent-control-plane.md) (`agent-control-plane`, 7 member(s))
- [Agent Execution (untrusted TypeScript)](groups/agent-execution-plane.md) (`agent-execution-plane`, 2 member(s))
- [Enforcement & Credentials (Rust)](groups/enforcement-credentials-rust.md) (`enforcement-credentials-rust`, 3 member(s))
- [External Services](groups/external-services.md) (`external-services`, 2 member(s))
- [Interaction Layer](groups/interaction-layer.md) (`interaction-layer`, 3 member(s))
- [Isolated Sandboxes](groups/isolated-sandboxes.md) (`isolated-sandboxes`, 1 member(s))
- [State](groups/persistent-state-memory.md) (`persistent-state-memory`, 3 member(s))
- [Platform Infrastructure](groups/platform-infrastructure.md) (`platform-infrastructure`, 2 member(s))
<!-- generated:end file:system-map -->
