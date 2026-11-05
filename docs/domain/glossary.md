<!-- generated:start cap:glossary-intro -->
# System Intent & Glossary

The overall outcome this system exists to achieve, the canonical component names projected from the architecture canvas, and the authoritative business vocabulary. Treat these terms as carrying their defined meaning throughout the project.
<!-- generated:end cap:glossary-intro -->

<!-- generated:start cap:components-heading -->
## Components

Canonical component names projected from the architecture canvas.
<!-- generated:end cap:components-heading -->

<!-- generated:start comp:agent-orchestrator -->
- **Agent Runtime** (`agent-orchestrator`) - backend component. Trusted TypeScript workflow code (its own deployment unit on Temporal). It runs one durable workflow per task, where every model turn and tool call is a checkpointed activity with an idempotency key. Approvals, follow-ups and external waits are timers resolved by Policy Guard signals. A delegation or handoff runs as a child workflow that the guard starts once it has approved it; there is no separate message bus in v1. Plain inter-agent messages are the exception: the runtime itself inserts the immutable runtime.agent_message row (text stored only there, never in the event payload) and appends an untrusted agent.message event (source agent:<id>) to the Event Log via the runtime_service role. That role is restricted by RLS to same-owner, non-self sender/recipient pairs and to task.* (system trust) and agent.message (untrusted) event types; the message's hop and correlation_id carry onto the task it starts. It routes unaddressed goals from trust=user events to the user's default (coordinator) agent, creates one linked task per mentioned agent, and holds resource leases. It compacts transcripts past a token threshold, and issues task-scoped presigned artifact URLs to the in-VM daemon. It cannot write approvals, grants or rules.
<!-- generated:end comp:agent-orchestrator -->

<!-- generated:start comp:agent-worker -->
- **Agent Instances & Ephemeral Workers** (`agent-worker`) - backend component. Untrusted TypeScript (it runs as Temporal activity workers, its own deployment unit). It executes each user-defined agent's steps under its pinned definition and its own SPIFFE identity. It loads context through the Memory & Context Engine, calls models through the Model Gateway, and proposes every action and inter-agent primitive (delegate, message, request_review, handoff, broadcast, agent_request) to the Policy Guard over the versioned gRPC contract. It has no direct path to tools, the internet, secrets, other agents or approvals. Agents may spawn ephemeral workers for parallel sub-steps; workers inherit a subset of the parent's grants and die with the task. Messages from other agents are semi-trusted input and never grant permissions. It writes conversation turns to Interaction History and step events to the Event Log.
<!-- generated:end comp:agent-worker -->

<!-- generated:start comp:artifact-store -->
- **Files & Artifacts** (`artifact-store`) - storage component. Object storage for file artifacts, the team-scoped shared workspace (each item with an owner and ACL), agent VM snapshots and full task transcripts.
<!-- generated:end comp:artifact-store -->

<!-- generated:start comp:channel-gateway -->
- **Channel Gateway** (`channel-gateway`) - gateway component. Normalises messages from web/mobile, Slack, Teams, email and SMS and parses @handle mentions: each mentioned agent gets a task (linked as a group), unaddressed messages go to the user's default agent. Delivers replies, approval prompts and batched notifications (results, blockers, approvals only) with per-agent quiet hours; an agent keeps the same context across channels.
<!-- generated:end comp:channel-gateway -->

<!-- generated:start comp:computer-runtime -->
- **Agent VMs** (`computer-runtime`) - custom component. One VM per user by default, shared by that user's agents: each agent runs as its own Linux user with its own Xvfb + x11vnc desktop, private home and Chromium profile, and the agents on the VM share /shared. An agent can be opted into its own isolated VM, which mounts /shared only when the user turns shared_enabled on (built, #180; placement is resolved by computer-runtime from computer.agent_settings, never by the caller). A VM is created on first use (an agent's first computer action or the user's first live view) and idles down: paused after 10 min, hibernated after 2 h, archived to cold storage after 30 days, except that a RUNNING VM stays awake while a background program's owner has an unfinished task and the daemon reports a running program. An agent can run background programs in its VM: transient units in their own PID namespace, with a per-agent cap and memory limit, loopback ports 41000-48999, no display and no unix sockets; they do not restart after a cold boot. computer-runtime (Rust gRPC, mTLS with SPIFFE ids) owns the VM lifecycle (starting, running, paused, hibernated, archived, failed), the control lock, the live-view RFB relay for the Platform API, the shared-file RPCs, and action execution: it runs an agent action only for agent-worker and only after re-checking the Policy Guard ALLOW decision. It records which agent owns programs on which VM, and on agent delete, archive or placement change stops them itself with no Guard token (StopAgentPrograms; a sleeping VM at next wake), and asks ListAgentPrograms whether any still run. The Rust in-VM daemon (vm-daemon) accepts calls only from computer-runtime. Built: the Firecracker driver on KVM hosts (jailer, a network namespace per VM, vsock as the only path in or out, snapshots and a cold-storage archive). It is the default in the Compose stack; the in-memory fake driver remains for tests and hosts without KVM (VM_DRIVER=fake). Each cold boot mints the guest a leaf certificate (spiffe://magnet.local/vm/<vm_id>, 30 days) from the vm-issuer CA, delivered on a read-only config drive mounted at /etc/magnet; the VM is cold-booted to renew it near expiry. E2B or Modal later as an optional managed adapter. Planned: a signed Ed25519 Execution Token from Policy Guard, verified by computer-runtime and again by the VM daemon. The VM holds no credentials. Planned (Set 9): desktop browsing through the Egress Proxy (CONNECT).
<!-- generated:end comp:computer-runtime -->

<!-- generated:start comp:connected-apps -->
- **Connected Applications** (`connected-apps`) - custom component. Third-party apps (email, calendar, docs, etc.) the agent acts on and receives webhooks from.
<!-- generated:end comp:connected-apps -->

<!-- generated:start comp:event-ingestion -->
- **Event Ingestion API** (`event-ingestion`) - gateway component. Write-only entry point (deployment unit: own TypeScript service) that turns inbound user messages, connector webhooks and system signals into durable events on the Event Log. Webhooks must pass per-source signature verification. Only messages from verified identities of the owning user (OIDC token, or a channel identity linked in the Identity Provider) are recorded as instructions (trust=user). Everything else - such as email from strangers addressed to a handle, or webhook payloads - is recorded as untrusted content that can inform a task but never command it. It serves no reads; reads go through the Platform API. It writes to the single event table owned by the Event Log.
<!-- generated:end comp:event-ingestion -->

<!-- generated:start comp:event-log -->
- **Event Log** (`event-log`) - queue component. The single append-only audit trail and event table. It records inbound events, triggers, plans, model I/O summaries, tool calls, policy decisions, approvals, and guard-approved inter-agent messages and broadcasts, every row tagged with user_id, agent_id, task_id and trust. Writers append only through role-restricted inserts; at runtime there are no updates or deletes (enforced by the event_no_update_delete trigger and forced RLS). The only exception is a deliberate, one-off corrective migration (e.g. 0055, which removed duplicate agent.message.dropped rows) run by the migration owner, which temporarily disables the trigger and NO FORCE RLS, deletes the rows, and restores them; it must be reviewed as an audit-affecting change. It is the only audit source. Interaction History holds conversation transcripts for recall, Temporal history exists only to execute workflows, and Files & Artifacts holds blobs only. It is Postgres append-only in v1.
<!-- generated:end comp:event-log -->

<!-- generated:start comp:interaction-history -->
- **Interaction History** (`interaction-history`) - database component. Conversation transcripts (user and agent turns per thread, per agent or agent group), used for recall and context compaction. It is not the audit trail; the Event Log is. Every row carries user_id and is isolated by row-level security. It runs on Postgres in v1, with large transcripts offloaded to Files & Artifacts.
<!-- generated:end comp:interaction-history -->

<!-- generated:start comp:llm-providers -->
- **Hosted LLM Providers** (`llm-providers`) - custom component. Hosted model APIs (Anthropic, OpenAI and others) used as stateless, interchangeable backends behind the Model Gateway; open-weight models are self-hosted via vLLM.
<!-- generated:end comp:llm-providers -->

<!-- generated:start comp:memory-engine -->
- **Memory & Context Engine** (`memory-engine`) - backend component. A trusted TypeScript service (its own deployment unit, reached over gRPC). It builds the context for each model call from the user profile, plus the top-k agent-private and team memories for the goal within a token budget. It consolidates new facts after sessions, and is the sole writer of memory, serving list, correct and delete requests from the Platform API. Every record carries user_id, scope, agent_id, source, trust, kind and confidence. Records from untrusted sources never become standing rules without user confirmation. All queries are tenant-scoped.
<!-- generated:end comp:memory-engine -->

<!-- generated:start comp:memory-store -->
- **Identity & Memory Store** (`memory-store`) - database component. Canonical, inspectable and correctable records of the user's profile, preferences, facts, goals and experiences.
<!-- generated:end comp:memory-store -->

<!-- generated:start comp:model-gateway -->
- **Model Gateway** (`model-gateway`) - backend component. A single internal gRPC service (its own TypeScript deployment unit) in front of all model providers: Anthropic, OpenAI, and open-weight models via self-hostable vLLM. It routes by task class (frontier model for planner and coordinator, cheap model for triage, summarisation and proactive scans). It owns prompt caching, retries, rate limits, per-user and per-agent token budgets and cost metering, and runs user prompt tools with no network access. The Policy Guard's intent judge gets a reserved quota that agent load cannot starve. It also owns linking a user's own model-provider account: the ProviderConnections gRPC service (StartSubscriptionLink / CompleteSubscriptionLink, callable only by the Platform API) runs the Claude and ChatGPT subscription sign-in flows (enabled by ANTHROPIC_OAUTH_CLIENT_ID / OPENAI_OAUTH_CLIENT_ID) and stores the resulting per-user credentials in the Secrets Vault. OAuth consent for Connected Applications stays with the OAuth Broker.
<!-- generated:end comp:model-gateway -->

<!-- generated:start comp:operational-store -->
- **Operational State** (`operational-store`) - database component. The system of record for agents, definitions, tools, grants, rules, tasks, checkpoints, approvals, leases, triggers and shared files. It runs on Postgres and is split into schemas, each owned by one component's role: registry (agent, agent_definition, agent_request, Agent Registry), tools (tool, tool_version, mcp_server, oauth_connection, Tool & MCP Registry / OAuth Broker), policy (grant, policy_rule, policy_decision, approval, execution_token, written only by Policy Guard), runtime (task, checkpoint, lease, message, Agent Runtime and Agent Instances), scheduling (trigger, Task Scheduler), and computer (shared_file, the team-scoped shared-file records for Agent VMs; Platform API reads it through a read-only role). Other components get read-only roles where an edge allows it. Every tenant-owned row carries user_id and is isolated by row-level security. task.id is a ULID, and there is exactly one task table.
<!-- generated:end comp:operational-store -->

<!-- generated:start comp:policy-engine -->
- **Policy Guard** (`policy-engine`) - backend component. A separate Rust service (its own deployment unit) that no agent can modify, sitting between the runtime and every side effect: tool calls, egress, and inter-agent primitives (delegate, message, request_review, handoff, broadcast, agent_request). For each proposed action it computes the canonical Action Hash, then evaluates in a fixed order: (1) always-ask entries, which no rule can override; (2) hard rules: risk class, connector scopes, domain and recipient allowlists checked against structured arguments, spend and rate limits, and collaboration limits (can_delegate_to, accepts_tasks_from, hop limit, depth cap); (3) user policy rules, resolved deny → ask → allow across user, agent and tool scopes; (4) the task's mode (proactive tasks are read-only); (5) the intent judge, called over gRPC on a dedicated Model Gateway quota. The judge can only tighten an outcome, and if it is unavailable the guard fails closed to ask. Exceptions that skip the judge: a user allow rule that resolves to allow (taint still applies); a READ on internal:files, internal:computer, internal:routines, internal:rooms (except a READ-risk rooms post, which is a risk mismatch and is judged), internal:skills or internal:secrets; a reversible secret request; rooms@1:post; and a reversible computer write, which covers click, type and exec. A tainted reversible write on internal:files or a secret request stays allowed. The same write on internal:computer stays allowed only when the VM egress gate and the Guard destination gate both enforce, and asks when either is off or shadow. On an approved retry (the action already carries a user approval), a judge ask or unavailable result becomes allow and taint is not applied, because the user has already decided that action. Every decision is written to policy_decision and the Event Log. On allow, it issues a single-use, signed Execution Token bound to the hash and forwards the action to the Connector Runner, Code Tool Sandbox or Agent VM. On ask, it creates the approval (it is the only writer of approvals), receives decisions from the Platform API (step-up auth for high risk) or the Channel Gateway (low risk only for SMS/email), and signals the Temporal workflow. An approved delegation or handoff starts a child workflow under the target agent's own grants. It applies taint tracking to untrusted data (skipped for approved retries), and treats each agent as its own principal, authenticated by its SPIFFE identity.
<!-- generated:end comp:policy-engine -->

<!-- generated:start comp:search-providers -->
- **Search Providers** (`search-providers`) - custom component. Web search APIs used for research tasks.
<!-- generated:end comp:search-providers -->

<!-- generated:start comp:secrets-vault -->
- **Secrets Vault** (`secrets-vault`) - storage component. Holds all credentials (model provider keys, OAuth refresh tokens, API keys for user MCP servers and HTTP tools, browser login credentials) under per-user encryption keys. Secrets are referenced by handle (e.g. cred:amazon) and only injected at the Egress Proxy or Connector Runner after the action is decided; payments use tokenised methods, never raw card numbers.
<!-- generated:end comp:secrets-vault -->

<!-- generated:start comp:semantic-index -->
- **Semantic Index** (`semantic-index`) - database component. Derived vector index over canonical memory records and history for retrieval; rebuildable from the canonical stores.
<!-- generated:end comp:semantic-index -->

<!-- generated:start comp:task-scheduler -->
- **Task Scheduler** (`task-scheduler`) - backend component. A trusted TypeScript service that starts work the user did not directly address. It reads the crons and event filters from each agent's pinned definition (via Agent Registry), materialises them as trigger rows, and fires schedules. It consumes webhook events from the Event Log and matches them against event filters, polling where a service has no push. It runs opt-in proactive scans within a per-agent daily budget. Every firing inserts the task row (runtime.task), appends trigger.fired and task.created, and starts a Temporal task workflow. Proactive tasks are started with mode=proactive, which the Policy Guard enforces as read-only; their output is suggestions, not actions.
<!-- generated:end comp:task-scheduler -->


<!-- generated:start comp:web-app -->
- **Web App** (`web-app`) - frontend component. The user's browser console for their team of agents: chat with any agent by @handle (or the default coordinator), create and edit agent definitions in a form or YAML editor with versioned deploys and rollback, attach tools and register MCP servers, and grant them per agent. It also shows the shared task board, approval cards with the exact action, per-agent memory (view, edit, delete), the readable audit timeline, per-agent dashboards (tasks, approval rate, guard blocks, token and VM spend, errors), and the live VM take-over view. An account Settings modal (tabs: Account, Appearance, Notifications, About) holds model providers, channel linking and linked identities, theme information and per-agent notification preferences; each settings row has a stable id and /settings#<id> deep-links to it.
<!-- generated:end comp:web-app -->

<!-- generated:start cap:system-intent -->
## System Intent

A multi-user, hosted and self-hostable platform where each user runs a team of long-lived agents they define themselves. Every agent has a versioned declarative definition (role, instructions, model, tools, MCP servers, permissions, triggers), an immutable ID, a globally unique @handle the user can address in any channel, its own sandboxed VM and its own service identity. Agents collaborate by delegating, messaging, reviewing and handing off work, and keep working between conversations on schedules, events and a read-only proactive mode. Principles: (1) agents are persistent, model sessions are disposable; (2) state is durable - every task is a resumable, auditable, cancellable workflow; (3) LLM output is never authority - every side effect, including inter-agent primitives, passes through a Rust Policy Guard no agent can modify, and credentials are injected only by the Egress Proxy after the guard has signed the action; (4) tenants are isolated - every tenant-owned row carries user_id under row-level security; (5) memory is a separate system agents read and propose to; (6) intelligence is replaceable behind one Model Gateway; (7) human-in-the-loop by default with full audit. v1 deployment scope: multi-tenant hosted service built only from self-hostable dependencies (Postgres with pgvector, Temporal, HashiCorp Vault, S3-compatible object storage such as MinIO, an OIDC identity provider such as Keycloak, SPIRE, Firecracker/Kata VMs; managed sandboxes such as E2B are an optional adapter), so the same deployment runs on a single self-hosted cluster. Non-goals v1: own frontier model, local-machine control, cross-organisation shared agents, confidential VMs.
<!-- generated:end cap:system-intent -->

<!-- generated:start cap:definitions -->
## Definitions

Authoritative business terms for this system.

### Action Hash

A canonical hash of a proposed action: agent, tool, structured arguments and destination. Approvals and Execution Tokens bind to it, so an approved or authorized action cannot be swapped for a different one.

### Agent

One user-defined, long-lived agent among the many a user owns. It is a pinned version of an Agent Definition plus a runtime instance with its own VM, service identity, Policy Guard principal, grants, private memory and audit stream. It outlives every reasoning session and model.

**Structure:** id (ULID, immutable), user_id, handle, active_definition_version, vm_id, status

**Lifecycle:** It is created by the user, or by user approval of an Agent Request, and goes active once its VM and identity are provisioned. A deploy is an explicit change of its pinned definition version, and can be rolled back. It can be paused. Deleting it removes its private memory; its team contributions are kept only if the user chooses.

### Agent Request

A proposal filed by an agent to create a new persistent agent (a proposed definition plus a reason). Only the user's approval creates the agent and assigns its handle.

**Lifecycle:** pending → approved (agent created) | rejected | expired

### Approval

A human decision that policy requires before a specific action executes. It is bound to that action's Action Hash, and only the Policy Guard writes it. A decision on a high-risk action needs step-up authentication; SMS and email replies can only approve low-risk actions.

**Lifecycle:** pending → approved | denied | expired; the owning task waits in waiting_approval meanwhile. Once approved, the guard issues an Execution Token for the matching hash only.

### Checkpoint

A persisted snapshot of a task's progress (completed steps, intermediate results) that lets work resume in a new reasoning session after interruption.

### Delegation

One agent asking another to take on a goal. The Policy Guard checks it against can_delegate_to / accepts_tasks_from, hop limits and depth caps. It runs as a Temporal child workflow with its own task row under the target agent's own grants, never the requester's.

**Lifecycle:** requested → guard-checked → child task queued → running → done | failed | cancelled. The parent gets status events and the result.

### Event

An immutable record of something meaningful happening - a user message, scheduled trigger, webhook, task transition or approval - appended to the Event Log. The common input to all three execution flows.

**Structure:** id, type, source, payload, occurred_at

### Execution Token

A short-lived token, signed by the Policy Guard, that authorizes exactly one action. The Egress Proxy, Connector Runner and sandboxes verify it before they act, and the proxy injects a credential only when presented with a valid token.

**Structure:** jti, agent_id, user_id, action_hash, destination, credential_handle, expires_at

**Lifecycle:** It is issued by the guard when the action is allowed, or after the matching approval. It is single-use: its jti is recorded on use and rejected on replay. It expires within seconds to minutes.

### Grant

A per-agent permission on a tool, MCP tool or collaboration primitive, with mode allow, approve or deny and optional limits. Attaching a tool to a definition never implies a grant.

**Structure:** agent_id, user_id, tool_id or mcp_tool, mode, limits

### Handle

A globally unique, human-readable address for an Agent, made of the owner's username prefix and a user-chosen suffix (e.g. @glenn-research). Mention parsers in every channel resolve it to the agent ID. Only messages from verified identities of the owning user count as instructions; anything else addressed to a handle is untrusted content.

**Lifecycle:** It is assigned when the agent is created and can be renamed. An old handle stays reserved for 30 days and redirects to the agent.

### Memory Record

A canonical, inspectable and user-correctable fact, scoped as agent-private, team-shared or user-profile, that records which agent wrote it and from what source and trust level. It is distinct from interaction history and from task execution state.

**Structure:** id, user_id, scope, agent_id, kind, content, source, trust, confidence, embedding, updated_at

**Lifecycle:** It is proposed by agents or consolidation and written only by the Memory & Context Engine. The user can correct or delete it, and a newer record can supersede it. Records from untrusted sources never become standing rules without user confirmation.

### Policy Rule

A user-scoped rule the Policy Guard evaluates, such as a standing approval, a deny or an always-ask entry. The guard evaluates in this order: always-ask entries, then hard rules (risk class, scopes, domains, spend, rate), then user rules resolved deny → ask → allow across scopes, then the agent's mode (e.g. proactive is read-only), then the intent judge. Always-ask entries cannot be overridden by any rule.

**Structure:** id, user_id, scope (user / agent / tool), conditions, mode (allow / ask / deny), always_ask, expires_at

### Proactivity Scope

A user-defined boundary on agent-initiated work: which triggers may start tasks, what actions are allowed, spending/model budgets, and notification policy.

### Reasoning Session

A short-lived, disposable invocation of one or more model calls by an Agent Worker to advance one step of a Task.

**Lifecycle:** Started by the orchestrator for a task step; builds context, calls models, requests actions, writes a checkpoint, then ends. Never resumed - the next step starts a fresh session from the checkpoint.

### Task

A durable unit of work owned by one agent, run as one Temporal workflow and shown on the team task board. It starts from a direct address, a schedule, an event trigger or a delegation.

**Structure:** id (ULID), user_id, owner_agent_id, parent_task_id, requested_by (user or agent), mode (normal | proactive), goal, status, workflow_id, checkpoints, linked events and approvals

**Lifecycle:** queued -> running -> (waiting_approval | paused) -> running ... -> done | failed | cancelled. Survives restarts; interrupted running tasks are re-queued from the last checkpoint.

### Tenant

A platform user account and everything it owns: agents, tools, MCP servers, grants, rules, tasks, memory and audit. Every tenant-owned row carries user_id and is isolated by Postgres row-level security.
<!-- generated:end cap:definitions -->


<!-- generated:start comp:agent-registry -->
- **Agent Registry** (`agent-registry`) - backend component. Owns user-defined agents: JSON-Schema-validated, immutable versioned definitions; immutable ULID agent IDs; globally unique @owner-handle handles (renameable, old handle reserved and redirecting for 30 days); templates; SPIFFE workload identities; and agent_request approvals - only a user's approval creates a persistent agent. A new definition version is deployed only after recorded tasks are replayed against it (evals); rollback re-pins the previous version.
<!-- generated:end comp:agent-registry -->

<!-- generated:start comp:code-tool-sandbox -->
- **Code Tool Sandbox** (`code-tool-sandbox`) - custom component. Runs each user code tool call (typed Python or TypeScript function) in its own short-lived isolated sandbox, never inside the agent VM; egress only via the Egress Proxy.
<!-- generated:end comp:code-tool-sandbox -->

<!-- generated:start comp:connector-runner -->
- **Connector Runner** (`connector-runner`) - backend component. A separate TypeScript service, outside every agent VM and untrusted, that runs first-party and vetted MCP connectors, user HTTP tools and calls to user-registered remote MCP servers. It executes only actions forwarded by the Policy Guard with a valid Execution Token. It holds no secrets: every outbound call goes through the Egress Proxy, which injects the credential. It also performs MCP tools/list introspection for the Tool & MCP Registry. Its outputs are tagged untrusted before they reach agent context.
<!-- generated:end comp:connector-runner -->

<!-- generated:start comp:egress-proxy -->
- **Egress Proxy** (`egress-proxy`) - gateway component. The only route to the internet from Agent VMs, the Code Tool Sandbox and the Connector Runner, and the only component that injects credentials. It is a Rust deployment unit. Each request must carry a single-use Execution Token signed by the Policy Guard. The proxy verifies the signature, expiry, jti replay and the destination, then resolves the credential handle (e.g. cred:amazon) from the Secrets Vault and injects it. Requests without a token may reach only the per-agent read-only domain allowlist, with no credentials. It enforces domains and tokens only; recipient checks happen in the Policy Guard against structured arguments. It also forwards task-scoped presigned uploads and downloads to Files & Artifacts. Guest VM traffic carries no execution token: the VM destination gate (EGRESS_VM_GATE_MODE) defaults to enforce in Helm and shadow in Compose, and enforce refuses a public host the Guard has not allowed. Off refuses to start when NODE_ENV is production unless EGRESS_VM_GATE_ALLOW_OFF=1. It never exposes secrets to the caller.
<!-- generated:end comp:egress-proxy -->

<!-- generated:start comp:oauth-broker -->
- **OAuth Broker** (`oauth-broker`) - backend component. Runs OAuth consent flows at the narrowest scope the user picks, stores refresh tokens in the vault, mints short-lived access tokens per call, and revokes instantly on disconnect (removing the service's tools from the registry).
<!-- generated:end comp:oauth-broker -->

<!-- generated:start comp:tool-mcp-registry -->
- **Tool & MCP Registry** (`tool-mcp-registry`) - backend component. Registers catalogue tools, user HTTP/code/prompt tools and user remote MCP servers as immutable versions with a per-action risk class (read, write-reversible, write-irreversible, spend); lints descriptions for injection, introspects and pins MCP tool schemas, and requires re-approval on schema change. The injection red-team suite runs on every tool and MCP registration change; tool lists are served lazily per task (tool search).
<!-- generated:end comp:tool-mcp-registry -->

<!-- generated:start comp:user-mcp-servers -->
- **User MCP Servers** (`user-mcp-servers`) - custom component. Remote Streamable-HTTP MCP servers registered by users; the platform connects to them only from the connector runner through the egress proxy and never hosts their code.
<!-- generated:end comp:user-mcp-servers -->

<!-- generated:start comp:evals-analytics -->
- **Evals & Analytics** (`evals-analytics`) - backend component. An offline tier, never in the live request path. It replays recorded tasks against new model or definition versions, but gates only risky definition changes (new tools, grants or models); instruction-only edits and brand-new agents deploy without replay. Replaying a user's logs requires that user's opt-in. It runs the injection red-team suite on every tool and MCP registration change, and produces per-agent dashboards from read-only replicas.
<!-- generated:end comp:evals-analytics -->

<!-- generated:start comp:mobile-apps -->
- **Mobile Apps** (`mobile-apps`) - frontend component. Native iOS and Android companions focused on approvals: chat with agents by @handle, reliable push and actionable approval notifications, background handling, and biometric confirmation for high-risk approvals.
<!-- generated:end comp:mobile-apps -->

<!-- generated:start comp:identity-provider -->
- **Identity Provider** (`identity-provider`) - gateway component. Self-hostable OIDC provider for user authentication, including step-up (WebAuthn) for high-risk approvals, and for verifying the channel identities linked to each user (Slack ID, email, phone).
<!-- generated:end comp:identity-provider -->

<!-- generated:start comp:platform-api -->
- **Platform API** (`platform-api`) - backend component. Authenticated read/write API for the web and mobile apps (deployment unit: own TypeScript service). It serves the task board, memory (via the Memory & Context Engine, the only memory writer), agent CRUD and deploys (via Agent Registry), tool, MCP and policy-rule registration (via Tool & MCP Registry and Policy Guard), approval decisions (forwarded to Policy Guard, which alone writes approvals; high-risk decisions need step-up auth), presigned artifact URLs, and the VM take-over stream proxy. Every query is scoped to the caller's user_id.
<!-- generated:end comp:platform-api -->

<!-- generated:start comp:temporal -->
- **Temporal** (`temporal`) - queue component. Self-hosted durable workflow engine: one workflow per task, delegations as child workflows, approvals and waits as timers. Its history exists only to execute workflows; it is not the audit trail.
<!-- generated:end comp:temporal -->

<!-- generated:start comp:workload-identity -->
- **Workload Identity** (`workload-identity`) - backend component. Issues SPIFFE identities and workload certificates so the guard, connector runner and proxy authenticate callers with mTLS. Each service's SPIFFE-ID certificate is a static Vault secret at magnet/<svc>/tls (seeded by deploy/ci/seed-vault.sh), mounted into the pod by an ExternalSecret (deploy/services.yaml helmMtls) rather than fetched from SPIRE over the Workload API. Agent-instance identities are still registered with SPIRE by Agent Runtime.
<!-- generated:end comp:workload-identity -->

<!-- generated:start comp:ci-pipeline -->
- **CI Pipeline** (`ci-pipeline`) - custom component.
<!-- generated:end comp:ci-pipeline -->
