<!-- generated:start cap:overview-intro -->
# Architecture Overview

15 component(s) declared on the architecture canvas. Topology: [system-map.md](system-map.md).
<!-- generated:end cap:overview-intro -->

<!-- generated:start comp:agent-orchestrator -->
## Agent Control (`agent-orchestrator`, BACKEND)

Trusted control card that owns agents and tools and runs their task workflows. Code: services/agent-runtime, services/task-scheduler, services/agent-registry, services/tool-mcp-registry (four deployments).

Agent Runtime & Scheduler (services/agent-runtime, services/task-scheduler): Trusted TypeScript workflow code (its own deployment unit on Temporal). It runs one durable workflow per task, where every model turn and tool call is a checkpointed activity with an idempotency key. Approvals, follow-ups and external waits are timers resolved by Policy Guard signals. A delegation or handoff runs as a child workflow that the guard starts once it has approved it; there is no separate message bus in v1. Plain inter-agent messages are the exception: the runtime itself inserts the immutable runtime.agent_message row (text stored only there, never in the event payload) and appends an untrusted agent.message event (source agent:<id>) to the Event Log via the runtime_service role. That role is restricted by RLS to same-owner, non-self sender/recipient pairs and to task.* (system trust) and agent.message (untrusted) event types; the message's hop and correlation_id carry onto the task it starts. It routes unaddressed goals from trust=user events to the user's default (coordinator) agent, creates one linked task per mentioned agent, and holds resource leases. It compacts transcripts past a token threshold, and issues task-scoped presigned artifact URLs to the in-VM daemon. It cannot write approvals, grants or rules. The scheduler half starts work the user did not directly address: it reads crons and event filters from each agent's pinned definition, materialises them as trigger rows (scheduling schema), fires schedules, matches webhook events from the Event Log against event filters (polling where a service has no push), and runs opt-in proactive scans within a per-agent daily budget. Every firing inserts runtime.task, appends trigger.fired and task.created, and starts a Temporal task workflow; proactive tasks start with mode=proactive, which Policy Guard enforces as read-only. Canvas-level merge: in code the scheduler is still its own deployment (services/task-scheduler) on the same Temporal task queue.

Agent & Tool Registry (services/agent-registry, services/tool-mcp-registry): Owns user-defined agents: JSON-Schema-validated, immutable versioned definitions; immutable ULID agent IDs; globally unique @owner-handle handles (renameable, old handle reserved and redirecting for 30 days); templates; SPIFFE workload identities; and agent_request approvals - only a user's approval creates a persistent agent. A new definition version is deployed with its eval status recorded as not_required; no eval gate blocks a deploy, and rollback re-pins the previous version. Also registers catalogue tools, user HTTP and prompt tools and user remote MCP servers as immutable versions with a per-action risk class (read, write-reversible, write-irreversible, spend), and lints descriptions for injection. A custom MCP server is previewed through the Policy Guard and registered by the hash of what the user reviewed; a listed connector (shipped data such as GitHub) pins its reviewed tool set without introspection and is re-pinned when that data changes. A refresh sweep (hourly by default) re-introspects custom servers: a removed tool is revoked at once, a tool whose input schema changed is paused (the guard blocks it) while the others stay live, and the change waits for the user to approve it by hash. It also owns the connection records (tools.oauth_connection: status active, needs_reconnect or revoked; write_enabled), is the only writer of them, and refuses tools whose connection needs reconnecting. Tool lists are served lazily per task (tool search). Canvas-level merge: in code this is still two deployments (services/agent-registry owning the registry schema, services/tool-mcp-registry owning the tools schema) sharing the registry/v1 proto package.

**Tech:** TypeScript, Node.js, Zod, Temporal TypeScript SDK, OpenTelemetry, cron expressions, Temporal client, JSON Schema, SPIFFE, Postgres, OpenAPI, MCP
<!-- generated:end comp:agent-orchestrator -->

<!-- generated:start comp:agent-worker -->
## Agent Execution (`agent-worker`, BACKEND)

Untrusted execution card: everything that runs agent steps and tool calls outside the VMs. Code: services/agent-worker and services/connector-runner (two deployments).

Agent Instances & Ephemeral Workers (services/agent-worker): Untrusted TypeScript (it runs as Temporal activity workers, its own deployment unit). It executes each user-defined agent's steps under its pinned definition and its own SPIFFE identity. It loads context through the Memory & Context Engine, calls models through the Model Gateway, and proposes every action and inter-agent primitive (delegate, message, request_review, handoff, broadcast, agent_request) to the Policy Guard over the versioned gRPC contract. It has no direct path to tools, the internet, secrets, other agents or approvals. Agents may spawn ephemeral workers for parallel sub-steps; workers inherit a subset of the parent's grants and die with the task. Messages from other agents are semi-trusted input and never grant permissions. It writes conversation turns to Interaction History and step events to the Event Log. When a Memory & Context Engine address is configured it asks BrainLookup, with a 300 ms deadline and failing open, for lessons after a failed tool call and for a strong lesson before a call; a before-call lesson stands in for the first call of that shape in the task (nothing is proposed or run) and the text arrives as an untrusted record. It also appends a tool.outcome event for the tools it runs itself. The skills tool can read a skill or, in an attended task only, file a proposal for a new or changed skill that waits for the user's review; the worker never saves a skill.

Connector Runner (services/connector-runner): A separate TypeScript service, outside every agent VM and untrusted, that runs first-party and vetted MCP connectors, user HTTP tools and calls to user-registered remote MCP servers. It executes only actions forwarded by the Policy Guard with a valid Execution Token. It holds no secrets: every outbound call goes through the Egress Proxy, which injects the credential. It also performs MCP tools/list introspection for the Tool & MCP Registry. Its outputs are tagged untrusted before they reach agent context.

**Tech:** TypeScript, Node.js, Zod, MCP TypeScript SDK, Temporal activities (TS), OpenTelemetry, MCP TypeScript SDK (Streamable HTTP client)
<!-- generated:end comp:agent-worker -->

<!-- generated:start comp:artifact-store -->
## Files & Artifacts (`artifact-store`, STORAGE)

Object storage for file artifacts, the team-scoped shared workspace (each item with an owner and ACL), agent VM snapshots and full task transcripts.

**Tech:** Filesystem / S3-compatible object storage, S3-compatible (MinIO self-hosted), Presigned URLs
<!-- generated:end comp:artifact-store -->


<!-- generated:start comp:computer-runtime -->
## Agent VMs (`computer-runtime`, CUSTOM)

One VM per user by default, shared by that user's agents: each agent runs as its own Linux user with its own Xvfb + x11vnc desktop, private home and Chromium profile, and the agents on the VM share /shared. An agent can be opted into its own isolated VM, which mounts /shared only when the user turns shared_enabled on (built, #180; placement is resolved by computer-runtime from computer.agent_settings, never by the caller). A VM is created on first use (an agent's first computer action or the user's first live view) and idles down: paused after 10 min, hibernated after 2 h, archived to cold storage after 30 days, except that a RUNNING VM stays awake while a background program's owner has an unfinished task and the daemon reports a running program, or while the daemon reports running a program whose keep-awake check time (set by start_program's keep_awake_minutes or renewed by keep_program_awake) is not yet due, is due but not yet asked, or was asked less than the grace time ago (PROGRAM_KEEP_AWAKE_GRACE_SECS, 15 min by default), or while an agent has a pending program wake (wake_when with a program) that has not fired, reached its deadline or been marked by a restart; a timer wake never holds or wakes a VM. When the check time comes and the owner has no unfinished task, computer-runtime appends one computer.keep_awake_check_due event (trust system) for the owner; a check left unanswered for the grace time ends the hold, and an owner whose programs must stop never holds. An agent can run background programs in its VM: transient units in their own PID namespace, with a per-agent cap and memory limit, loopback ports 41000-48999 and no unix sockets (except in desktop mode); by default a program has no display, but StartProgram.display gives it its own hidden, TCP-only Xvfb, separate from the agent's desktop, and StartProgram.desktop runs it on the real desktop display, where every start asks the user; they do not restart after a cold boot. computer-runtime (Rust gRPC, mTLS with SPIFFE ids) owns the VM lifecycle (starting, running, paused, hibernated, archived, failed), the control lock, the live-view RFB relay for the Platform API, the shared-file RPCs, and action execution: it runs an agent action only for agent-worker and only after verifying the Policy Guard's Execution Token and claiming the decision. The shared-file RPCs (PutSharedFile, CommitSharedFile, MoveSharedFile, DeleteSharedFile, ListSharedChanges) are called by the in-VM daemon itself, authenticated as spiffe://magnet.local/vm/<vm_id> and relayed host-side over vsock port 4241 to computer-runtime's gRPC port; this daemon-to-runtime sync is the VM's only call into computer-runtime, scoped to its own VM's /shared, and it never reaches the Platform API, Postgres or other control-plane services. It records which agent owns programs on which VM, and on agent delete, archive or placement change stops them itself with no Guard token (StopAgentPrograms; a sleeping VM at next wake), and asks ListAgentPrograms whether any still run. When a task ends, agent-runtime asks it to remove that task's scratch folder (~/scratch/<task_id> in the agent's home), and it calls the daemon's ClearTaskScratch with no Guard token; a VM that is not running is not woken and gets the clear once it runs again. The Rust in-VM daemon (vm-daemon) accepts calls only from computer-runtime. Built: the Firecracker driver on KVM hosts (jailer, a network namespace per VM, vsock as the only path in or out, snapshots and a cold-storage archive). It is the default in the Compose stack; the in-memory fake driver remains for tests and hosts without KVM (VM_DRIVER=fake). Each cold boot mints the guest a leaf certificate (spiffe://magnet.local/vm/<vm_id>, 30 days) from the vm-issuer CA, delivered on a read-only config drive mounted at /etc/magnet; the VM is cold-booted to renew it near expiry. E2B or Modal later as an optional managed adapter. Built: Policy Guard signs an Ed25519 Execution Token for each action it allows computer-runtime to run; computer-runtime verifies it, and the VM daemon verifies it again for actions sent to the VM. The VM holds no credentials. Planned (Set 9): desktop browsing through the Egress Proxy (CONNECT).

**Tech:** Firecracker (primary real driver, dev default), Rust (in-VM daemon, VM orchestrator), rcgen (per-VM leaf certificates), Playwright over CDP (planned), Chromium, noVNC/WebRTC, E2B/Modal (later, optional managed adapter)
<!-- generated:end comp:computer-runtime -->

Full design: [Agent computer](agent-computer.md).

<!-- generated:start comp:connected-apps -->
## External Services (`connected-apps`, CUSTOM)

Third-party services outside the system boundary. All are untrusted.

External APIs: Third-party APIs reached only through the Egress Proxy: connected applications (email, calendar, docs, etc.) the agent acts on and receives webhooks from, and web search APIs used for research tasks.

Channel Provider APIs (Slack, Teams, Twilio, SMTP): Third-party messaging providers (Slack, Microsoft Teams, Twilio SMS, Mailgun/SMTP email). Inbound traffic is untrusted and signature-verified by Channel Gateway; outbound delivery only to user-owned destinations.

Hosted LLM Providers: Hosted model APIs (Anthropic, OpenAI and others) used as stateless, interchangeable backends behind the Model Gateway; open-weight models are self-hosted via vLLM.
<!-- generated:end comp:connected-apps -->

<!-- generated:start comp:event-ingestion -->
## Ingress Gateway (`event-ingestion`, GATEWAY)

Single ingress card for everything entering the system from users and outside providers. Code: services/event-ingestion and services/channel-gateway (two deployments).

Event Ingestion API (services/event-ingestion): Write-only entry point (deployment unit: own TypeScript service) that turns inbound user messages, connector webhooks and system signals into durable events on the Event Log. Webhooks must pass per-source signature verification. Only messages from verified identities of the owning user (OIDC token, or a channel identity linked in the Identity Provider) are recorded as instructions (trust=user). Everything else - such as email from strangers addressed to a handle, or webhook payloads - is recorded as untrusted content that can inform a task but never command it. It serves no reads; reads go through the Platform API. It writes to the single event table owned by the Event Log.

Channel Gateway (services/channel-gateway): Normalises messages from web/mobile, Slack, Teams, email and SMS and parses @handle mentions: each mentioned agent gets a task (linked as a group), unaddressed messages go to the user's default agent. Delivers replies, approval prompts and batched notifications (results, blockers, approvals only) with per-agent quiet hours; an agent keeps the same context across channels.

**Tech:** Node.js, TypeScript, jose, Connect (gRPC), Slack API, Microsoft Teams Bot Framework, Email (inbound parse / SMTP), SMS gateway, Web Push, OpenTelemetry, APNs, FCM, Mailgun inbound routes, Twilio, nodemailer (SMTP), jose (Bot Framework JWT)
<!-- generated:end comp:event-ingestion -->






<!-- generated:start comp:model-gateway -->
## Model & Memory Services (`model-gateway`, BACKEND)

Trusted card for model access and agent memory. Code: services/model-gateway and services/memory-engine (two deployments).

Model Gateway (services/model-gateway): A single internal gRPC service (its own TypeScript deployment unit) in front of all model providers: Anthropic, OpenAI, and open-weight models via self-hostable vLLM. It routes by task class (frontier model for planner and coordinator, cheap model for triage, summarisation and proactive scans). It owns prompt caching, retries, rate limits, per-user and per-agent token budgets and cost metering, and runs user prompt tools with no network access. The Policy Guard's intent judge gets a reserved quota that agent load cannot starve. It also owns linking a user's own model-provider account: the ProviderConnections gRPC service (StartSubscriptionLink / CompleteSubscriptionLink, callable only by the Platform API) runs the Claude and ChatGPT subscription sign-in flows (enabled by ANTHROPIC_OAUTH_CLIENT_ID / OPENAI_OAUTH_CLIENT_ID) and stores the resulting per-user credentials in the Secrets Vault. OAuth consent for Connected Applications stays with the OAuth Broker.

Memory & Context Engine (services/memory-engine): A trusted TypeScript service (its own deployment unit, reached over gRPC). It builds the context for each model call from the user profile, plus the top-k agent-private and team memories for the goal within a token budget. It consolidates new facts after sessions, and is the sole writer of memory, serving list, correct and delete requests from the Platform API. Every record carries user_id, scope, agent_id, source, trust, kind and confidence. Records from untrusted sources never become standing rules without user confirmation. All queries are tenant-scoped. It also hosts the brain, an optional offline learner. A job reads each user's recorded tool.outcome, approval, task and feedback events and keeps per-user lessons in the brain schema, keyed by call shape (tool > program > subcommand > shape). Each agent runs the brain off, shadow (records what it would have served) or on, with a user default. Per-user thresholds (with floors and ceilings, tuned weekly, lockable) decide when a lesson moves up or is served; lessons for one fix under sibling keys roll up into one, and a fix seen in three or more programs is offered as an analogy after an error. BrainAdmin (Platform API only) lists, pins, edits, deletes and pauses lessons, sets modes, locks thresholds and returns stats. BrainLookup (Agent Worker only) serves at most two short lessons after a tool error, or one strong lesson in place of a call, as a tagged record the agent may ignore, and appends a brain.lesson_served event. It gives knowledge, never permission: lessons hold call shapes (names), not values; a lesson learned from tainted input goes only to a tainted task; no lesson can approve, grant or change a rule. The job runs every BRAIN_JOB_INTERVAL_MS milliseconds, hourly (3600000) by default and in the shipped deployments; setting it to 0 turns the job off.

**Tech:** TypeScript, Node.js, Anthropic SDK, OpenAI SDK, vLLM (open-weight serving), OpenTelemetry, Embeddings, gRPC, pgvector
<!-- generated:end comp:model-gateway -->

<!-- generated:start comp:operational-store -->
## Postgres (`operational-store`, DATABASE)

The single PostgreSQL instance holding all relational state. It is split into schemas, each owned by one component's role, and other components get read-only roles only where an edge allows it. Every tenant-owned row carries user_id and is isolated by row-level security.

Operational State: the system of record for agents, definitions, tools, grants, rules, tasks, checkpoints, approvals, leases, triggers and shared files. It is split into schemas: registry (agent, agent_definition, agent_request, Agent Registry), tools (tool, tool_version, mcp_server, oauth_connection, Agent & Tool Registry; the OAuth Broker changes a connection only through the registry), policy (grant, written by Agent Registry; policy_rule, written by Policy Guard and Agent Registry; policy_decision, approval and execution_token, written only by Policy Guard), runtime (task, checkpoint, lease, message, user_secret metadata, user_skills, skill_version and skill_proposal; Agent Runtime, Agent Instances and Platform API through narrow roles; the worker files a skill proposal only through a function that caps pending proposals at 3 per agent), scheduling (trigger, Agent Runtime & Scheduler), brain (setting, job_state, base_rate, lesson, lesson_evidence, served, paused_group, threshold, threshold_change, lesson_link; Memory & Context Engine, written as brain_writer, which can also append brain.lesson_served events and cannot read the event log; the job reads its input as memory_engine_reader, limited to tool.outcome, task.completed, task.failed, approval.decided, computer.control_changed and task.feedback), and computer (shared_file, the team-scoped shared-file records for Agent VMs; Platform API reads it through a read-only role). task.id is a ULID, and there is exactly one task table.

Event Log (event_log schema): the single append-only audit trail and event table. It records inbound events, triggers, plans, model I/O summaries, tool calls and their outcomes (tool.outcome), policy decisions, approvals, task feedback (task.feedback), served-lesson markers (brain.lesson_served), and guard-approved inter-agent messages and broadcasts, every row tagged with user_id, agent_id, task_id and trust. Writers append only through role-restricted inserts; at runtime there are no updates or deletes (enforced by the event_no_update_delete trigger and forced RLS). The only exception is a deliberate, one-off corrective migration (e.g. 0055, which removed duplicate agent.message.dropped rows) run by the migration owner, which temporarily disables the trigger and NO FORCE RLS, deletes the rows, and restores them; it must be reviewed as an audit-affecting change. It is the only audit source. Temporal history exists only to execute workflows, and Files & Artifacts holds blobs only. Delivered via an outbox table plus LISTEN/NOTIFY.

Interaction History: conversation transcripts (user and agent turns per thread, per agent or agent group), used for recall and context compaction. It is not the audit trail; the Event Log is. Large transcripts are offloaded to Files & Artifacts.

Identity & Memory: canonical, inspectable and correctable records of the user's profile, preferences, facts, goals and experiences. Only the Memory & Context Engine writes memory. Brain lessons are not memory records; they live in their own schema.

Semantic Index: a derived pgvector index over canonical memory records and history for retrieval; rebuildable from the canonical stores.

**Tech:** PostgreSQL, Plain SQL migrations, pgvector, LISTEN/NOTIFY (outbox table)
<!-- generated:end comp:operational-store -->

<!-- generated:start comp:policy-engine -->
## Policy Guard (`policy-engine`, BACKEND)

A separate Rust service (its own deployment unit) that no agent can modify, sitting between the runtime and every side effect: tool calls, egress, and inter-agent primitives (delegate, message, request_review, handoff, broadcast, agent_request). For each proposed action it computes the canonical Action Hash, then evaluates in a fixed order: (1) always-ask entries, which no rule can override; (2) hard rules: risk class, connector scopes, domain and recipient allowlists checked against structured arguments, spend and rate limits, and collaboration limits (can_delegate_to, accepts_tasks_from, hop limit, depth cap); (3) user policy rules, resolved deny → ask → allow across user, agent and tool scopes; (4) the task's mode (proactive tasks are read-only); (5) the intent judge, called over gRPC on a dedicated Model Gateway quota. The judge can only tighten an outcome, and if it is unavailable the guard fails closed to ask. Exceptions: a user allow rule that resolves to allow skips the judge (taint still applies), and a READ action on the internal computer destination is allowed without the judge after the user rules; and on an approved retry (the action already carries a user approval), a judge ask or unavailable result becomes allow and taint is not applied, because the user has already decided that action. Every decision is written to policy_decision and the Event Log. On allow, it issues a single-use, signed Execution Token bound to the hash and forwards the action to the Connector Runner, Code Tool Sandbox or Agent VM. On ask, it creates the approval (it is the only writer of approvals), receives decisions from the Platform API (step-up auth for high risk) or the Channel Gateway (low risk only for SMS/email), and signals the Temporal workflow. An approved delegation or handoff starts a child workflow under the target agent's own grants. It applies taint tracking to untrusted data (skipped for approved retries; a files@1:view adds no web label when the task was started directly by the user (hop 0, depth 0, no routine, not a sub-agent) and the database shows its starting event is the user's own web-app message.received carrying a source 'paste' reference to exactly that path, version and sha256, with the stored file still that version and text/plain), and treats each agent as its own principal, authenticated by its SPIFFE identity. A tool the registry reports as paused (a changed MCP tool awaiting approval) or whose connection needs reconnecting is blocked with that reason (tool_paused, connection_needs_reconnect). Filing a skill proposal (skills@1 propose) is allowed only in an attended task started by the user: not from a routine, not after a hop, not from a delegated task. It appends a tool.outcome event (call shape as argument names only, status, error class, duration) for each dispatched or blocked tool call, best effort.

**Tech:** Rust, Cedar, gRPC / protobuf (tonic), OpenTelemetry
<!-- generated:end comp:policy-engine -->


<!-- generated:start comp:secrets-vault -->
## Secrets Vault (`secrets-vault`, STORAGE)

Holds all credentials (model provider keys, OAuth refresh tokens, API keys for user MCP servers and HTTP tools, browser login credentials) under per-user encryption keys. Secrets are referenced by handle (e.g. cred:amazon) and only injected at the Egress Proxy after the action is decided; the Connector Runner holds no secrets. A connection's credential is conn.<id>, written only by the OAuth Broker. Payments use tokenised methods, never raw card numbers.

**Tech:** HashiCorp Vault, Cloud KMS (per-user keys), HashiCorp Vault (self-hostable)
<!-- generated:end comp:secrets-vault -->




<!-- generated:start comp:web-app -->
## Web App (`web-app`, FRONTEND)

The user's browser console for their team of agents: chat with any agent by @handle (or the default coordinator), create and edit agent definitions in a form or YAML editor with versioned deploys and rollback, attach tools and register MCP servers, and grant them per agent; preview, apply, remove and save setups (bundles of tool actions, skills and a sub-agent setting) on any agent and point templates at one. It also shows the shared task board, approval cards with the exact action, the readable audit timeline, per-agent dashboards (tasks, approval rate, guard blocks, token and VM spend, errors), and the live VM take-over view. An account Settings modal (tabs: Account, Appearance, Notifications, About) holds model providers, channel linking and linked identities, theme information and per-agent notification preferences; each settings row has a stable id and /settings#<id> deep-links to it. Settings can delete the record of a revoked secret, and the window is wider. Account-menu pages: Lessons (/brain: lessons grouped by tool or program; pin, edit, delete, pause a group; per-agent brain modes; thresholds with locks; stats), Connections (listed apps with OAuth sign-in and a write switch, pasted-key connections, custom MCP connectors with a review step, a list of changed tools to approve, reconnect notices; /oauth/callback finishes a sign-in), Skills (history and rollback, reach badge, per-agent skill settings (on, off or from a setup, and the tool actions a skill is missing), per-user defaults for new agents, and a per-agent switch for proposing skills, on by default) and Review (skill proposals the agent filed, with a diff to accept, edit, reject or widen; the pending count shows in the account menu). Replies on finished tasks carry a thumbs up and down, and a note when a lesson was served. A Plans tab on the panel of an agent that has development plans shows each plan (tasks by wave, self-run checks, reviews with their commit range, findings, notes and decisions, the repo map, model rounds and tokens); there the user approves a plan marked risky, clears a risk flag and acknowledges a blocking finding closed with a reason, and the conversation a waiting plan belongs to says so. Settings has a 'Search and memory' section where the user chooses whether agents also search by meaning (off until they turn it on; then the deployment's embedding model or an own one) and sees what is indexed; the agent panel has 'Pinned knowledge', a small set of documents given to that agent whole in every task, each untrusted until the user vouches for it. Both appear only when the deployment has retrieval on.

**Tech:** TypeScript, React, PWA, oidc-client-ts, Vite, Jest
<!-- generated:end comp:web-app -->





<!-- generated:start comp:egress-proxy -->
## Credential Egress (`egress-proxy`, GATEWAY)

Rust card that owns outside-app credentials and is the only route to the internet from Agent VMs, the Code Tool Sandbox and the Connector Runner. Code: services/egress-proxy and services/oauth-broker (two deployments).

Egress Proxy (services/egress-proxy): The only route to the internet from Agent VMs, the Code Tool Sandbox and the Connector Runner, and the only component that injects credentials. It is a Rust deployment unit. Each request must carry a single-use Execution Token signed by the Policy Guard. The proxy verifies the signature, expiry, jti replay and the destination, then resolves the credential handle (e.g. cred:amazon) from the Secrets Vault and injects it. Requests without a token may reach only the per-agent read-only domain allowlist, with no credentials. It enforces domains and tokens only; recipient checks happen in the Policy Guard against structured arguments. It also forwards task-scoped presigned uploads and downloads to Files & Artifacts. It never exposes secrets to the caller.

OAuth Broker (services/oauth-broker): Holds the credentials behind a user's connections to outside apps and is the only writer of connection credentials (Vault creds/conn.<id>, refresh records under oauth/conn.<id>); Platform API is its only caller. It stores pasted API keys; runs OAuth authorization-code + PKCE sign-in for listed connectors at read scopes, adding write scopes only when the user asks for write; renews access tokens before expiry with Vault check-and-set so a revoke or new sign-in wins; sets a connection to needs_reconnect when the provider refuses the refresh token; and on disconnect deletes the stored credential and marks the connection revoked in the registry. The Egress Proxy, never the broker or an agent, injects the credential into a call.

**Tech:** Rust, hyper, rustls, tokio, Ed25519 token verification, OAuth 2.0, axum
<!-- generated:end comp:egress-proxy -->






<!-- generated:start comp:identity-provider -->
## Platform Infrastructure (`identity-provider`, CUSTOM)

Cross-cutting, self-hostable infrastructure used by many components: identity, durable workflows and workload identity.

Identity Provider (Keycloak): Self-hostable OIDC provider for user authentication, including step-up (WebAuthn) for high-risk approvals, and for verifying the channel identities linked to each user (Slack ID, email, phone).

Temporal: Self-hosted durable workflow engine: one workflow per task, delegations as child workflows, approvals and waits as timers. Its history exists only to execute workflows; it is not the audit trail.

SPIRE (workload identity): Optional issuer of per-agent workload identities. Agent Runtime registers an entry per agent (spiffe://magnet.local/agent/<id>; infra/spire, services/agent-runtime/src/spire-entries.ts), and Agent Instances fetch those SVIDs through the SPIRE agent's Delegated Identity API to authenticate each agent to Policy Guard. SPIRE does not issue service certificates (see Cross-cutting below). Its upstream authority is the same CA that Policy Guard trusts.

Cross-cutting: All internal gRPC/HTTPS uses mTLS with SPIFFE ids (spiffe://magnet.local/<workload>) in the certificate SAN; those edges are implied and not drawn. Service certificates are static leaves, not SPIRE SVIDs: in Compose they are signed by the dev CA from the tls-init job (scripts/dev-all-tls.mjs), and in Helm they are read from Vault at magnet/<svc>/tls through ExternalSecrets. SPIRE issues only per-agent SVIDs (spiffe://magnet.local/agent/<id>, entries created by agent-runtime and fetched by agent-worker over the Delegated Identity API); it is optional (Helm spire.enabled, and both services run without it). Every dependency here and in State must stay self-hostable (Temporal, Keycloak, SPIRE, Vault, MinIO, Postgres). A managed service may be used only behind an adapter.

**Tech:** OIDC, Keycloak, WebAuthn, Temporal Server, PostgreSQL persistence, SPIRE
<!-- generated:end comp:identity-provider -->

<!-- generated:start comp:platform-api -->
## Platform API (`platform-api`, BACKEND)

Authenticated read/write API for the web and mobile apps (deployment unit: own TypeScript service). It serves the task board, memory (via the Memory & Context Engine, the only memory writer), agent CRUD and deploys (via Agent Registry), tool, MCP and policy-rule registration (via the Agent & Tool Registry and Policy Guard), approval decisions (forwarded to Policy Guard, which alone writes approvals; high-risk decisions need step-up auth), presigned artifact URLs, and the VM take-over stream proxy. It also serves the user's connections to outside apps (pasted-key connections, listed connectors with OAuth sign-in and a write switch, custom MCP connectors with preview and review by hash, per-tool change review, per-agent connection grants), the brain pages (lessons, groups, modes, thresholds, stats; proxied to the Memory & Context Engine), a thumbs up or down on a finished task (task.feedback), skills (version history and rollback, reach, proposals the user accepts, rejects or widens) and secrets, including deleting a revoked secret's record to free its name. Every query is scoped to the caller's user_id.

**Tech:** TypeScript, Node.js, Zod, OpenTelemetry, ws, jose
<!-- generated:end comp:platform-api -->

<!-- generated:start comp:license-server -->
## License Server (`license-server`, CUSTOM)
<!-- generated:end comp:license-server -->
