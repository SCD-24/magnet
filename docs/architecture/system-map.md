<!-- generated:start file:system-map -->
# System Map

```mermaid
graph TD
    agent-orchestrator["Agent Control <br/> <small>(BACKEND)</small>"]
    agent-worker["Agent Execution <br/> <small>(BACKEND)</small>"]
    artifact-store["Files & Artifacts <br/> <small>(STORAGE)</small>"]
    computer-runtime["Agent VMs <br/> <small>(CUSTOM)</small>"]
    connected-apps["External Services <br/> <small>(CUSTOM)</small>"]
    egress-proxy["Credential Egress <br/> <small>(GATEWAY)</small>"]
    event-ingestion["Ingress Gateway <br/> <small>(GATEWAY)</small>"]
    identity-provider["Platform Infrastructure <br/> <small>(CUSTOM)</small>"]
    model-gateway["Model & Memory Services <br/> <small>(BACKEND)</small>"]
    operational-store["Postgres <br/> <small>(DATABASE)</small>"]
    platform-api["Platform API <br/> <small>(BACKEND)</small>"]
    policy-engine["Policy Guard <br/> <small>(BACKEND)</small>"]
    secrets-vault["Secrets Vault <br/> <small>(STORAGE)</small>"]
    web-app["Web App <br/> <small>(FRONTEND)</small>"]
    agent-orchestrator -->|Task dispatch| agent-worker
    agent-orchestrator -->|gRPC mTLS (GetComputerSettings: agent placement for the run context and the VM's memory for the wave width; PrepareSubAgentWorkspace, FinishSubAgentWorkspace: a sub-agent's own working folder in the agent's VM, a git worktree on its own branch or a plain folder, made after the Guard allowed the spawn and removed when it ends unchanged; MergeSubAgentWorkspaces: merges the branches of a round's plan-task sub-agents into the plan's branch in task order and reports conflicts)| computer-runtime
    agent-orchestrator -->|HTTPS mTLS (replies, approval prompts, notification digests)| event-ingestion
    agent-orchestrator -->|Temporal SDK (workflows, child workflows, timers); SPIRE Entry API (per-agent entries, optional)| identity-provider
    agent-orchestrator -->|gRPC (context build: recent turns, the memory items most relevant to the task text with recency as the tie-break, the agent's pinned documents, and whether retrieval is on - the memory tool is offered only then; Retrieval.Search to pick the skills that fit a task when an agent has more than the list holds)| model-gateway
    agent-orchestrator -->|SQL (Agent & Tool Registry: registry and tools schemas, policy grants and registry-default per-action tool rules, tool risk classes; Agent Runtime & Scheduler: tasks, checkpoints, leases, insert-only agent_message, triggers, INSERT runtime.task on fire, with no write to approvals, grants or rules; reads runtime.plan and runtime.plan_task to check the plan task a sub-agent is spawned for, reads runtime.plan_review to build a reviewer's fixed header and marks a review started, refused or ended only through the runtime.plan_review_started / _refused / _ended functions, and removes a deleted agent's plans through runtime.purge_agent_plans) · event_log: subscribe / append (task.* system events, trigger.fired, untrusted agent.message; subscribe computer.wake_fired, which starts the agent's unattended woken task; subscribe computer.programs_restored, which starts the agent's unattended restart-continuation task (requested_by computer-runtime:restart); RLS-restricted)| operational-store
    agent-orchestrator -->|gRPC (action requests, approval resolution; IntrospectMcpServer for MCP tools/list)| policy-engine
    agent-worker -->|gRPC mTLS (ExecuteComputerAction, ExecuteFileAction; a fresh computer action returns size-capped result + content_type, treated as untrusted; replay returns the redacted summary only)| computer-runtime
    agent-worker -->|HTTPS (proxied connector and MCP calls)| egress-proxy
    agent-worker -->|Temporal activities; SPIRE Delegated Identity API (per-agent SVIDs, optional)| identity-provider
    agent-worker -->|gRPC mTLS (model calls; BrainLookup lessons, fail-open, knowledge only; Retrieval.Search for the memory tool - ranked snippets from the caller agent's memories, history and skills, answered as untrusted tool output, unavailable while retrieval is off)| model-gateway
    agent-worker -->|SQL (checkpoints; read runtime.task id/status under a per-task end lock before the final write; read and insert runtime.user_secret pending requests via agent_worker_secrets, metadata only; read runtime.user_skills and runtime.skill_setting and file pending skill proposals only through the runtime.file_skill_proposal function (cap 3 per agent) via agent_worker_skills; create, read and change development plans only through the runtime.plan_* functions via agent_worker_plan, which has no table access; read runtime.room / runtime.room_member and execute registry.room_author_handles via agent_worker_rooms, read-only) · event_log: SQL append (step events, tool.outcome, tool.started and room posts as agent.reply; role-restricted); execute event_log.room_post_count (per-task post cap count) · Interaction History: SQL · NOTIFY task_alive (liveness ping {user_id, task_id} every 20 s while a step runs; no row written)| operational-store
    agent-worker -->|HTTPS mTLS (agent routine mutations; SPIFFE agent-worker only)| platform-api
    agent-worker -->|gRPC / protobuf (action request, gate mode read; TS→Rust trust boundary)| policy-engine
    computer-runtime -->|HTTP(S) S3 presigned /shared URLs via vsock 4243 host relay (daemon -> object store; FIRECRACKER_OBJECT_STORE_ADDR, else SHARED_FILES_S3_ENDPOINT host:port; neither = no relay; TLS end to end for https URLs; bypasses Egress Proxy)| artifact-store
    computer-runtime -->|mTLS (SPIFFE computer-runtime to egress-proxy) over the vsock relay with MAGNET-VM preamble (v2 names the owner user id) and an optional MAGNET-AGENT line naming the agent or system traffic; TLS interception and credential injection for hosts with a user secret, opaque tunnel otherwise| egress-proxy
    computer-runtime -->|SQL (computer schema: vm, desktop, approved_package, package_offer, user_package_settings, vm_program_owner, vm_program, program_keep_awake, agent_wake); read of runtime.task and registry.agent status via SECURITY DEFINER computer.task_source_attachments, computer.agent_has_unfinished_task, computer.agent_programs_should_stop and computer.task_is_cancelled only; cross-tenant pending-wake sweep via SECURITY DEFINER computer.list_pending_wakes · event_log: SQL append (computer.state_changed, computer.deleted, computer.package_offer_opened, computer.packages_reinstalled, computer.packages_reinstall_failed, computer.keep_awake_check_due, computer.wake_fired, computer.programs_restored, tool.outcome; shared_file.* audit events with source agent:*; role-restricted, RLS-restricted); SQL read of message.received attachments via SECURITY DEFINER computer.task_source_attachments only| operational-store
    connected-apps -->|HTTPS signed webhooks (Slack, Teams, Mailgun, Twilio); untrusted, verified| event-ingestion
    egress-proxy -->|gRPC mTLS (OAuth Broker → ToolAdmin: connection status, write enabled)| agent-orchestrator
    egress-proxy -->|HTTPS (proxied calls; OAuth 2.0 token exchange and refresh; opaque TCP tunnel when EGRESS_VM_ALLOW_NON_WEB_PORTS is on)| connected-apps
    egress-proxy -->|gRPC mTLS (CheckEgress, RaiseEgressApproval; read only when EGRESS_VM_GATE_MODE is shadow or enforce)| policy-engine
    egress-proxy -->|Vault KV v2 (credential read for injection; connection credential and refresh-record writes with check-and-set)| secrets-vault
    event-ingestion -->|gRPC mTLS (resolve OIDC subject to user_id; ChannelLinks: sender resolution, link codes, threads, destination checks)| agent-orchestrator
    event-ingestion -->|HTTPS / SMTP (outbound delivery: replies, approval prompts, digests)| connected-apps
    event-ingestion -->|event_log: SQL append| operational-store
    event-ingestion -->|gRPC mTLS (DecideChannelApproval; Slack/Teams ≤ write_reversible, SMS/email read only)| policy-engine
    model-gateway -->|HTTPS (S3 API, SigV4; read-only GetObject of shared-file objects to index them, by a dedicated read-only user; never the checkpoint prefix)| artifact-store
    model-gateway -->|HTTPS (authenticated LLM provider calls; embedding calls for the retrieval index with the user's own provider connection, only for a user who turned search by meaning on)| connected-apps
    model-gateway -->|SQL (brain schema; memory items; the per-user retrieval index in schema memory - chunks, queue, state and the embedding setting - and an agent's pinned documents, written only by the Memory & Context Engine; reads history turns, custom skills and, in schema computer, shared-file rows, agent computer settings and a task's attachments to index and scope them; runtime.retrieval_task_scope to learn which agent a search is for) · event_log: read outcomes / feedback, append brain.lesson_served (role-restricted)| operational-store
    model-gateway -->|Per-user credential read/write (secret/users/<uid>/llm/*, creds/user.*, hosts/*)| secrets-vault
    platform-api -->|gRPC (agent CRUD, definitions, deploys, setups (SetAgentSetup), channel links, notification prefs; tool, MCP and connection admin)| agent-orchestrator
    platform-api -->|HTTPS (S3 API, SigV4; shared files PUT/GET/DELETE)| artifact-store
    platform-api -->|gRPC mTLS (status, control, settings, EnsureRunning, OpenStream RFB relay; ListWakes, CancelWake for the user's pending wake_when wakes)| computer-runtime
    platform-api -->|gRPC mTLS (OAuth Broker: ConnectionCredentials, OAuthFlow)| egress-proxy
    platform-api -->|gRPC (ListModels, ProviderConnections; memory list/correct/delete, BrainAdmin; KnowledgeAdmin: an agent's pinned documents, the user's embedding setting and index status; platform-api peer only)| model-gateway
    platform-api -->|SQL read (task board; RLS by user_id); SQL read/write scheduling.routine (routines CRUD; RLS by user_id); SQL write runtime.room / runtime.room_member via platform_api_rooms (rooms; RLS by user_id); runtime.user_secret metadata via platform_api_secrets (select, insert, update; delete revoked rows only); runtime.user_skills, runtime.skill_setting, runtime.skill_version and runtime.skill_proposal via platform_api_skills; runtime.user_setup via platform_api_setups; development plans via platform_api_plans: SELECT on the runtime.plan* tables and runtime.repo_map, changed only through the runtime.plan_approve, runtime.plan_clear_risk and runtime.plan_ack_finding functions · event_log: SQL read / LISTEN (live stream, user-scoped; step.model_call rows for a plan's rounds and tokens); SQL append (shared_file.* audit events, room.pause_resumed, room.lead_changed and task.feedback only; role-restricted)| operational-store
    platform-api -->|gRPC (approval decisions, policy rules; gate settings: mode, switches, allowlist, bundles, run grants)| policy-engine
    policy-engine -->|gRPC (grants & principals; tool risk classes; paused / reconnect-needed tools blocked)| agent-orchestrator
    policy-engine -->|gRPC (authorized action + Execution Token to Connector Runner)| agent-worker
    policy-engine -->|Execution Token (planned: Ed25519, issued by Policy Guard, carried by agent-worker; no direct call)| computer-runtime
    policy-engine -->|Signed Execution Token (Ed25519; agent, action hash, destination, credential handle, expiry) + key distribution| egress-proxy
    policy-engine -->|Temporal client (signal approval resolved; start guard-approved delegation / handoff child workflow)| identity-provider
    policy-engine -->|gRPC (intent judge, dedicated quota; guard fails closed)| model-gateway
    policy-engine -->|SQL (sole writer: approval, policy_decision, execution_token; writes policy_rule, except agent-scoped ask/deny tool rules owned by Agent Registry; reads computer.vm_program, SELECT only and RLS-restricted, for the restart_continuation exception) · event_log: SQL append (tool.outcome for dispatched or blocked tool calls; role-restricted)| operational-store
    web-app -->|HTTPS / WebSocket| event-ingestion
    web-app -->|OIDC (login, step-up)| identity-provider
    web-app -->|HTTPS / WebSocket (OIDC bearer)| platform-api
```

## Components

- [Agent Control](overview.md) (`agent-orchestrator`, backend)
- [Agent Execution](overview.md) (`agent-worker`, backend)
- [Files & Artifacts](overview.md) (`artifact-store`, storage)
- [Agent VMs](overview.md) (`computer-runtime`, custom)
- [External Services](overview.md) (`connected-apps`, custom)
- [Credential Egress](overview.md) (`egress-proxy`, gateway)
- [Ingress Gateway](overview.md) (`event-ingestion`, gateway)
- [Platform Infrastructure](overview.md) (`identity-provider`, custom)
- [Model & Memory Services](overview.md) (`model-gateway`, backend)
- [Postgres](overview.md) (`operational-store`, database)
- [Platform API](overview.md) (`platform-api`, backend)
- [Policy Guard](overview.md) (`policy-engine`, backend)
- [Secrets Vault](overview.md) (`secrets-vault`, storage)
- [Web App](overview.md) (`web-app`, frontend)

## Interactions

- [agent-orchestrator → agent-worker](interactions/agent-orchestrator--agent-worker.md) via `Task dispatch`
- [agent-orchestrator → computer-runtime](interactions/agent-orchestrator--computer-runtime.md) via `gRPC mTLS (GetComputerSettings: agent placement for the run context and the VM's memory for the wave width; PrepareSubAgentWorkspace, FinishSubAgentWorkspace: a sub-agent's own working folder in the agent's VM, a git worktree on its own branch or a plain folder, made after the Guard allowed the spawn and removed when it ends unchanged; MergeSubAgentWorkspaces: merges the branches of a round's plan-task sub-agents into the plan's branch in task order and reports conflicts)`
- [agent-orchestrator → event-ingestion](interactions/agent-orchestrator--event-ingestion.md) via `HTTPS mTLS (replies, approval prompts, notification digests)`
- [agent-orchestrator → identity-provider](interactions/agent-orchestrator--identity-provider.md) via `Temporal SDK (workflows, child workflows, timers); SPIRE Entry API (per-agent entries, optional)`
- [agent-orchestrator → model-gateway](interactions/agent-orchestrator--model-gateway.md) via `gRPC (context build: recent turns, the memory items most relevant to the task text with recency as the tie-break, the agent's pinned documents, and whether retrieval is on - the memory tool is offered only then; Retrieval.Search to pick the skills that fit a task when an agent has more than the list holds)`
- [agent-orchestrator → operational-store](interactions/agent-orchestrator--operational-store.md) via `SQL (Agent & Tool Registry: registry and tools schemas, policy grants and registry-default per-action tool rules, tool risk classes; Agent Runtime & Scheduler: tasks, checkpoints, leases, insert-only agent_message, triggers, INSERT runtime.task on fire, with no write to approvals, grants or rules; reads runtime.plan and runtime.plan_task to check the plan task a sub-agent is spawned for, reads runtime.plan_review to build a reviewer's fixed header and marks a review started, refused or ended only through the runtime.plan_review_started / _refused / _ended functions, and removes a deleted agent's plans through runtime.purge_agent_plans) · event_log: subscribe / append (task.* system events, trigger.fired, untrusted agent.message; subscribe computer.wake_fired, which starts the agent's unattended woken task; subscribe computer.programs_restored, which starts the agent's unattended restart-continuation task (requested_by computer-runtime:restart); RLS-restricted)`
- [agent-orchestrator → policy-engine](interactions/agent-orchestrator--policy-engine.md) via `gRPC (action requests, approval resolution; IntrospectMcpServer for MCP tools/list)`
- [agent-worker → computer-runtime](interactions/agent-worker--computer-runtime.md) via `gRPC mTLS (ExecuteComputerAction, ExecuteFileAction; a fresh computer action returns size-capped result + content_type, treated as untrusted; replay returns the redacted summary only)`
- [agent-worker → egress-proxy](interactions/agent-worker--egress-proxy.md) via `HTTPS (proxied connector and MCP calls)`
- [agent-worker → identity-provider](interactions/agent-worker--identity-provider.md) via `Temporal activities; SPIRE Delegated Identity API (per-agent SVIDs, optional)`
- [agent-worker → model-gateway](interactions/agent-worker--model-gateway.md) via `gRPC mTLS (model calls; BrainLookup lessons, fail-open, knowledge only; Retrieval.Search for the memory tool - ranked snippets from the caller agent's memories, history and skills, answered as untrusted tool output, unavailable while retrieval is off)`
- [agent-worker → operational-store](interactions/agent-worker--operational-store.md) via `SQL (checkpoints; read runtime.task id/status under a per-task end lock before the final write; read and insert runtime.user_secret pending requests via agent_worker_secrets, metadata only; read runtime.user_skills and runtime.skill_setting and file pending skill proposals only through the runtime.file_skill_proposal function (cap 3 per agent) via agent_worker_skills; create, read and change development plans only through the runtime.plan_* functions via agent_worker_plan, which has no table access; read runtime.room / runtime.room_member and execute registry.room_author_handles via agent_worker_rooms, read-only) · event_log: SQL append (step events, tool.outcome, tool.started and room posts as agent.reply; role-restricted); execute event_log.room_post_count (per-task post cap count) · Interaction History: SQL · NOTIFY task_alive (liveness ping {user_id, task_id} every 20 s while a step runs; no row written)`
- [agent-worker → platform-api](interactions/agent-worker--platform-api.md) via `HTTPS mTLS (agent routine mutations; SPIFFE agent-worker only)`
- [agent-worker → policy-engine](interactions/agent-worker--policy-engine.md) via `gRPC / protobuf (action request, gate mode read; TS→Rust trust boundary)`
- [computer-runtime → artifact-store](interactions/computer-runtime--artifact-store.md) via `HTTP(S) S3 presigned /shared URLs via vsock 4243 host relay (daemon -> object store; FIRECRACKER_OBJECT_STORE_ADDR, else SHARED_FILES_S3_ENDPOINT host:port; neither = no relay; TLS end to end for https URLs; bypasses Egress Proxy)`
- [computer-runtime → egress-proxy](interactions/computer-runtime--egress-proxy.md) via `mTLS (SPIFFE computer-runtime to egress-proxy) over the vsock relay with MAGNET-VM preamble (v2 names the owner user id) and an optional MAGNET-AGENT line naming the agent or system traffic; TLS interception and credential injection for hosts with a user secret, opaque tunnel otherwise`
- [computer-runtime → operational-store](interactions/computer-runtime--operational-store.md) via `SQL (computer schema: vm, desktop, approved_package, package_offer, user_package_settings, vm_program_owner, vm_program, program_keep_awake, agent_wake); read of runtime.task and registry.agent status via SECURITY DEFINER computer.task_source_attachments, computer.agent_has_unfinished_task, computer.agent_programs_should_stop and computer.task_is_cancelled only; cross-tenant pending-wake sweep via SECURITY DEFINER computer.list_pending_wakes · event_log: SQL append (computer.state_changed, computer.deleted, computer.package_offer_opened, computer.packages_reinstalled, computer.packages_reinstall_failed, computer.keep_awake_check_due, computer.wake_fired, computer.programs_restored, tool.outcome; shared_file.* audit events with source agent:*; role-restricted, RLS-restricted); SQL read of message.received attachments via SECURITY DEFINER computer.task_source_attachments only`
- [connected-apps → event-ingestion](interactions/connected-apps--event-ingestion.md) via `HTTPS signed webhooks (Slack, Teams, Mailgun, Twilio); untrusted, verified`
- [egress-proxy → agent-orchestrator](interactions/egress-proxy--agent-orchestrator.md) via `gRPC mTLS (OAuth Broker → ToolAdmin: connection status, write enabled)`
- [egress-proxy → connected-apps](interactions/egress-proxy--connected-apps.md) via `HTTPS (proxied calls; OAuth 2.0 token exchange and refresh; opaque TCP tunnel when EGRESS_VM_ALLOW_NON_WEB_PORTS is on)`
- [egress-proxy → policy-engine](interactions/egress-proxy--policy-engine.md) via `gRPC mTLS (CheckEgress, RaiseEgressApproval; read only when EGRESS_VM_GATE_MODE is shadow or enforce)`
- [egress-proxy → secrets-vault](interactions/egress-proxy--secrets-vault.md) via `Vault KV v2 (credential read for injection; connection credential and refresh-record writes with check-and-set)`
- [event-ingestion → agent-orchestrator](interactions/event-ingestion--agent-orchestrator.md) via `gRPC mTLS (resolve OIDC subject to user_id; ChannelLinks: sender resolution, link codes, threads, destination checks)`
- [event-ingestion → connected-apps](interactions/event-ingestion--connected-apps.md) via `HTTPS / SMTP (outbound delivery: replies, approval prompts, digests)`
- [event-ingestion → operational-store](interactions/event-ingestion--operational-store.md) via `event_log: SQL append`
- [event-ingestion → policy-engine](interactions/event-ingestion--policy-engine.md) via `gRPC mTLS (DecideChannelApproval; Slack/Teams ≤ write_reversible, SMS/email read only)`
- [model-gateway → artifact-store](interactions/model-gateway--artifact-store.md) via `HTTPS (S3 API, SigV4; read-only GetObject of shared-file objects to index them, by a dedicated read-only user; never the checkpoint prefix)`
- [model-gateway → connected-apps](interactions/model-gateway--connected-apps.md) via `HTTPS (authenticated LLM provider calls; embedding calls for the retrieval index with the user's own provider connection, only for a user who turned search by meaning on)`
- [model-gateway → operational-store](interactions/model-gateway--operational-store.md) via `SQL (brain schema; memory items; the per-user retrieval index in schema memory - chunks, queue, state and the embedding setting - and an agent's pinned documents, written only by the Memory & Context Engine; reads history turns, custom skills and, in schema computer, shared-file rows, agent computer settings and a task's attachments to index and scope them; runtime.retrieval_task_scope to learn which agent a search is for) · event_log: read outcomes / feedback, append brain.lesson_served (role-restricted)`
- [model-gateway → secrets-vault](interactions/model-gateway--secrets-vault.md) via `Per-user credential read/write (secret/users/<uid>/llm/*, creds/user.*, hosts/*)`
- [platform-api → agent-orchestrator](interactions/platform-api--agent-orchestrator.md) via `gRPC (agent CRUD, definitions, deploys, setups (SetAgentSetup), channel links, notification prefs; tool, MCP and connection admin)`
- [platform-api → artifact-store](interactions/platform-api--artifact-store.md) via `HTTPS (S3 API, SigV4; shared files PUT/GET/DELETE)`
- [platform-api → computer-runtime](interactions/platform-api--computer-runtime.md) via `gRPC mTLS (status, control, settings, EnsureRunning, OpenStream RFB relay; ListWakes, CancelWake for the user's pending wake_when wakes)`
- [platform-api → egress-proxy](interactions/platform-api--egress-proxy.md) via `gRPC mTLS (OAuth Broker: ConnectionCredentials, OAuthFlow)`
- [platform-api → model-gateway](interactions/platform-api--model-gateway.md) via `gRPC (ListModels, ProviderConnections; memory list/correct/delete, BrainAdmin; KnowledgeAdmin: an agent's pinned documents, the user's embedding setting and index status; platform-api peer only)`
- [platform-api → operational-store](interactions/platform-api--operational-store.md) via `SQL read (task board; RLS by user_id); SQL read/write scheduling.routine (routines CRUD; RLS by user_id); SQL write runtime.room / runtime.room_member via platform_api_rooms (rooms; RLS by user_id); runtime.user_secret metadata via platform_api_secrets (select, insert, update; delete revoked rows only); runtime.user_skills, runtime.skill_setting, runtime.skill_version and runtime.skill_proposal via platform_api_skills; runtime.user_setup via platform_api_setups; development plans via platform_api_plans: SELECT on the runtime.plan* tables and runtime.repo_map, changed only through the runtime.plan_approve, runtime.plan_clear_risk and runtime.plan_ack_finding functions · event_log: SQL read / LISTEN (live stream, user-scoped; step.model_call rows for a plan's rounds and tokens); SQL append (shared_file.* audit events, room.pause_resumed, room.lead_changed and task.feedback only; role-restricted)`
- [platform-api → policy-engine](interactions/platform-api--policy-engine.md) via `gRPC (approval decisions, policy rules; gate settings: mode, switches, allowlist, bundles, run grants)`
- [policy-engine → agent-orchestrator](interactions/policy-engine--agent-orchestrator.md) via `gRPC (grants & principals; tool risk classes; paused / reconnect-needed tools blocked)`
- [policy-engine → agent-worker](interactions/policy-engine--agent-worker.md) via `gRPC (authorized action + Execution Token to Connector Runner)`
- [policy-engine → computer-runtime](interactions/policy-engine--computer-runtime.md) via `Execution Token (planned: Ed25519, issued by Policy Guard, carried by agent-worker; no direct call)`
- [policy-engine → egress-proxy](interactions/policy-engine--egress-proxy.md) via `Signed Execution Token (Ed25519; agent, action hash, destination, credential handle, expiry) + key distribution`
- [policy-engine → identity-provider](interactions/policy-engine--identity-provider.md) via `Temporal client (signal approval resolved; start guard-approved delegation / handoff child workflow)`
- [policy-engine → model-gateway](interactions/policy-engine--model-gateway.md) via `gRPC (intent judge, dedicated quota; guard fails closed)`
- [policy-engine → operational-store](interactions/policy-engine--operational-store.md) via `SQL (sole writer: approval, policy_decision, execution_token; writes policy_rule, except agent-scoped ask/deny tool rules owned by Agent Registry; reads computer.vm_program, SELECT only and RLS-restricted, for the restart_continuation exception) · event_log: SQL append (tool.outcome for dispatched or blocked tool calls; role-restricted)`
- [web-app → event-ingestion](interactions/web-app--event-ingestion.md) via `HTTPS / WebSocket`
- [web-app → identity-provider](interactions/web-app--identity-provider.md) via `OIDC (login, step-up)`
- [web-app → platform-api](interactions/web-app--platform-api.md) via `HTTPS / WebSocket (OIDC bearer)`

## Groups

- [Trusted Control Plane (TypeScript)](groups/agent-control-plane.md) (`agent-control-plane`, 3 member(s))
- [Untrusted Execution](groups/agent-execution-plane.md) (`agent-execution-plane`, 2 member(s))
- [Enforcement & Credentials (Rust)](groups/enforcement-credentials-rust.md) (`enforcement-credentials-rust`, 2 member(s))
- [Interaction](groups/interaction-layer.md) (`interaction-layer`, 2 member(s))
- [State](groups/persistent-state-memory.md) (`persistent-state-memory`, 3 member(s))
<!-- generated:end file:system-map -->
