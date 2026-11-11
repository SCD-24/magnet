<!-- generated:start cap:glossary-intro -->
# System Intent & Glossary

The overall outcome this system exists to achieve, the canonical component names projected from the architecture canvas, and the authoritative business vocabulary. Treat these terms as carrying their defined meaning throughout the project.
<!-- generated:end cap:glossary-intro -->

<!-- generated:start cap:components-heading -->
## Components

Canonical component names projected from the architecture canvas.
<!-- generated:end cap:components-heading -->

<!-- generated:start comp:agent-orchestrator -->
- **Agent Runtime & Scheduler** (`agent-orchestrator`) - backend component. Trusted TypeScript workflow code (its own deployment unit on Temporal). It runs one durable workflow per task, where every model turn and tool call is a checkpointed activity with an idempotency key. Approvals, follow-ups and external waits are timers resolved by Policy Guard signals. A delegation or handoff runs as a child workflow that the guard starts once it has approved it; there is no separate message bus in v1. Plain inter-agent messages are the exception: the runtime itself inserts the immutable runtime.agent_message row (text stored only there, never in the event payload) and appends an untrusted agent.message event (source agent:<id>) to the Event Log via the runtime_service role. That role is restricted by RLS to same-owner, non-self sender/recipient pairs and to task.* (system trust) and agent.message (untrusted) event types; the message's hop and correlation_id carry onto the task it starts. It routes unaddressed goals from trust=user events to the user's default (coordinator) agent, creates one linked task per mentioned agent, and holds resource leases. It compacts transcripts past a token threshold, and issues task-scoped presigned artifact URLs to the in-VM daemon. It cannot write approvals, grants or rules. The scheduler half starts work the user did not directly address: it reads crons and event filters from each agent's pinned definition, materialises them as trigger rows (scheduling schema), fires schedules, matches webhook events from the Event Log against event filters (polling where a service has no push), and runs opt-in proactive scans within a per-agent daily budget. Every firing inserts runtime.task, appends trigger.fired and task.created, and starts a Temporal task workflow; proactive tasks start with mode=proactive, which Policy Guard enforces as read-only. Canvas-level merge: in code the scheduler is still its own deployment (services/task-scheduler) on the same Temporal task queue.
<!-- generated:end comp:agent-orchestrator -->

<!-- generated:start comp:agent-worker -->
- **Agent Instances & Ephemeral Workers** (`agent-worker`) - backend component. Untrusted TypeScript (it runs as Temporal activity workers, its own deployment unit). It executes each user-defined agent's steps under its pinned definition and its own SPIFFE identity. It loads context through the Memory & Context Engine, calls models through the Model Gateway, and proposes every action and inter-agent primitive (delegate, message, request_review, handoff, broadcast, agent_request) to the Policy Guard over the versioned gRPC contract. It has no direct path to tools, the internet, secrets, other agents or approvals. Agents may spawn ephemeral workers for parallel sub-steps; workers inherit a subset of the parent's grants and die with the task. Messages from other agents are semi-trusted input and never grant permissions. It writes conversation turns to Interaction History and step events to the Event Log. When a Memory & Context Engine address is configured it asks BrainLookup, with a 300 ms deadline and failing open, for lessons after a failed tool call and for a strong lesson before a call; a before-call lesson stands in for the first call of that shape in the task (nothing is proposed or run) and the text arrives as an untrusted record. It also appends a tool.outcome event for the tools it runs itself. The skills tool can read a skill or, in an attended task only, file a proposal for a new or changed skill that waits for the user's review; the worker never saves a skill.
<!-- generated:end comp:agent-worker -->

<!-- generated:start comp:artifact-store -->
- **Files & Artifacts** (`artifact-store`) - storage component. Object storage for file artifacts, the team-scoped shared workspace (each item with an owner and ACL), agent VM snapshots and full task transcripts.
<!-- generated:end comp:artifact-store -->

<!-- generated:start comp:channel-gateway -->
- **Channel Gateway** (`channel-gateway`) - gateway component. Normalises messages from web/mobile, Slack, Teams, email and SMS and parses @handle mentions: each mentioned agent gets a task (linked as a group), unaddressed messages go to the user's default agent. Delivers replies, approval prompts and batched notifications (results, blockers, approvals only) with per-agent quiet hours; an agent keeps the same context across channels.
<!-- generated:end comp:channel-gateway -->

<!-- generated:start comp:computer-runtime -->
- **Agent VMs** (`computer-runtime`) - custom component. One VM per user by default, shared by that user's agents: each agent runs as its own Linux user with its own Xvfb + x11vnc desktop, private home and Chromium profile, and the agents on the VM share /shared. An agent can be opted into its own isolated VM, which mounts /shared only when the user turns shared_enabled on (built, #180; placement is resolved by computer-runtime from computer.agent_settings, never by the caller). A VM is created on first use (an agent's first computer action or the user's first live view) and idles down: paused after 10 min, hibernated after 2 h, archived to cold storage after 30 days, except that a RUNNING VM stays awake while a background program's owner has an unfinished task and the daemon reports a running program, or while the daemon reports running a program whose keep-awake check time (set by start_program's keep_awake_minutes or renewed by keep_program_awake) is not yet due, is due but not yet asked, or was asked less than the grace time ago (PROGRAM_KEEP_AWAKE_GRACE_SECS, 15 min by default). When the check time comes and the owner has no unfinished task, computer-runtime appends one computer.keep_awake_check_due event (trust system) for the owner; a check left unanswered for the grace time ends the hold, and an owner whose programs must stop never holds. An agent can run background programs in its VM: transient units in their own PID namespace, with a per-agent cap and memory limit, loopback ports 41000-48999 and no unix sockets (except in desktop mode); by default a program has no display, but StartProgram.display gives it its own hidden, TCP-only Xvfb, separate from the agent's desktop, and StartProgram.desktop runs it on the real desktop display, where every start asks the user; they do not restart after a cold boot. computer-runtime (Rust gRPC, mTLS with SPIFFE ids) owns the VM lifecycle (starting, running, paused, hibernated, archived, failed), the control lock, the live-view RFB relay for the Platform API, the shared-file RPCs, and action execution: it runs an agent action only for agent-worker and only after re-checking the Policy Guard ALLOW decision. The shared-file RPCs (PutSharedFile, CommitSharedFile, MoveSharedFile, DeleteSharedFile, ListSharedChanges) are called by the in-VM daemon itself, authenticated as spiffe://magnet.local/vm/<vm_id> and relayed host-side over vsock port 4241 to computer-runtime's gRPC port; this daemon-to-runtime sync is the VM's only call into computer-runtime, scoped to its own VM's /shared, and it never reaches the Platform API, Postgres or other control-plane services. It records which agent owns programs on which VM, and on agent delete, archive or placement change stops them itself with no Guard token (StopAgentPrograms; a sleeping VM at next wake), and asks ListAgentPrograms whether any still run. The Rust in-VM daemon (vm-daemon) accepts calls only from computer-runtime. Built: the Firecracker driver on KVM hosts (jailer, a network namespace per VM, vsock as the only path in or out, snapshots and a cold-storage archive). It is the default in the Compose stack; the in-memory fake driver remains for tests and hosts without KVM (VM_DRIVER=fake). Each cold boot mints the guest a leaf certificate (spiffe://magnet.local/vm/<vm_id>, 30 days) from the vm-issuer CA, delivered on a read-only config drive mounted at /etc/magnet; the VM is cold-booted to renew it near expiry. E2B or Modal later as an optional managed adapter. Planned: a signed Ed25519 Execution Token from Policy Guard, verified by computer-runtime and again by the VM daemon. The VM holds no credentials. Planned (Set 9): desktop browsing through the Egress Proxy (CONNECT).
<!-- generated:end comp:computer-runtime -->

<!-- generated:start comp:connected-apps -->
- **External APIs** (`connected-apps`) - custom component. Third-party APIs reached only through the Egress Proxy: connected applications (email, calendar, docs, etc.) the agent acts on and receives webhooks from, and web search APIs used for research tasks.
<!-- generated:end comp:connected-apps -->

<!-- generated:start comp:event-ingestion -->
- **Event Ingestion API** (`event-ingestion`) - gateway component. Write-only entry point (deployment unit: own TypeScript service) that turns inbound user messages, connector webhooks and system signals into durable events on the Event Log. Webhooks must pass per-source signature verification. Only messages from verified identities of the owning user (OIDC token, or a channel identity linked in the Identity Provider) are recorded as instructions (trust=user). Everything else - such as email from strangers addressed to a handle, or webhook payloads - is recorded as untrusted content that can inform a task but never command it. It serves no reads; reads go through the Platform API. It writes to the single event table owned by the Event Log.
<!-- generated:end comp:event-ingestion -->



<!-- generated:start comp:llm-providers -->
- **Hosted LLM Providers** (`llm-providers`) - custom component. Hosted model APIs (Anthropic, OpenAI and others) used as stateless, interchangeable backends behind the Model Gateway; open-weight models are self-hosted via vLLM.
<!-- generated:end comp:llm-providers -->

<!-- generated:start comp:memory-engine -->
- **Memory & Context Engine** (`memory-engine`) - backend component. A trusted TypeScript service (its own deployment unit, reached over gRPC). It builds the context for each model call from the user profile, plus the top-k agent-private and team memories for the goal within a token budget. It consolidates new facts after sessions, and is the sole writer of memory, serving list, correct and delete requests from the Platform API. Every record carries user_id, scope, agent_id, source, trust, kind and confidence. Records from untrusted sources never become standing rules without user confirmation. All queries are tenant-scoped. It also hosts the brain, an optional offline learner. A job reads each user's recorded tool.outcome, approval, task and feedback events and keeps per-user lessons in the brain schema, keyed by call shape (tool > program > subcommand > shape). Each agent runs the brain off, shadow (records what it would have served) or on, with a user default. Per-user thresholds (with floors and ceilings, tuned weekly, lockable) decide when a lesson moves up or is served; lessons for one fix under sibling keys roll up into one, and a fix seen in three or more programs is offered as an analogy after an error. BrainAdmin (Platform API only) lists, pins, edits, deletes and pauses lessons, sets modes, locks thresholds and returns stats. BrainLookup (Agent Worker only) serves at most two short lessons after a tool error, or one strong lesson in place of a call, as a tagged record the agent may ignore, and appends a brain.lesson_served event. It gives knowledge, never permission: lessons hold call shapes (names), not values; a lesson learned from tainted input goes only to a tainted task; no lesson can approve, grant or change a rule. The job is off unless BRAIN_JOB_INTERVAL_MS is set above 0 (it is 0 in the shipped deployments).
<!-- generated:end comp:memory-engine -->


<!-- generated:start comp:model-gateway -->
- **Model Gateway** (`model-gateway`) - backend component. A single internal gRPC service (its own TypeScript deployment unit) in front of all model providers: Anthropic, OpenAI, and open-weight models via self-hostable vLLM. It routes by task class (frontier model for planner and coordinator, cheap model for triage, summarisation and proactive scans). It owns prompt caching, retries, rate limits, per-user and per-agent token budgets and cost metering, and runs user prompt tools with no network access. The Policy Guard's intent judge gets a reserved quota that agent load cannot starve. It also owns linking a user's own model-provider account: the ProviderConnections gRPC service (StartSubscriptionLink / CompleteSubscriptionLink, callable only by the Platform API) runs the Claude and ChatGPT subscription sign-in flows (enabled by ANTHROPIC_OAUTH_CLIENT_ID / OPENAI_OAUTH_CLIENT_ID) and stores the resulting per-user credentials in the Secrets Vault. OAuth consent for Connected Applications stays with the OAuth Broker.
<!-- generated:end comp:model-gateway -->

<!-- generated:start comp:operational-store -->
- **Postgres** (`operational-store`) - database component. The single PostgreSQL instance holding all relational state. It is split into schemas, each owned by one component's role, and other components get read-only roles only where an edge allows it. Every tenant-owned row carries user_id and is isolated by row-level security.
<!-- generated:end comp:operational-store -->

<!-- generated:start comp:policy-engine -->
- **Policy Guard** (`policy-engine`) - backend component. A separate Rust service (its own deployment unit) that no agent can modify, sitting between the runtime and every side effect: tool calls, egress, and inter-agent primitives (delegate, message, request_review, handoff, broadcast, agent_request). For each proposed action it computes the canonical Action Hash, then evaluates in a fixed order: (1) always-ask entries, which no rule can override; (2) hard rules: risk class, connector scopes, domain and recipient allowlists checked against structured arguments, spend and rate limits, and collaboration limits (can_delegate_to, accepts_tasks_from, hop limit, depth cap); (3) user policy rules, resolved deny → ask → allow across user, agent and tool scopes; (4) the task's mode (proactive tasks are read-only); (5) the intent judge, called over gRPC on a dedicated Model Gateway quota. The judge can only tighten an outcome, and if it is unavailable the guard fails closed to ask. Exceptions: a user allow rule that resolves to allow skips the judge (taint still applies), and a READ action on the internal computer destination is allowed without the judge after the user rules; and on an approved retry (the action already carries a user approval), a judge ask or unavailable result becomes allow and taint is not applied, because the user has already decided that action. Every decision is written to policy_decision and the Event Log. On allow, it issues a single-use, signed Execution Token bound to the hash and forwards the action to the Connector Runner, Code Tool Sandbox or Agent VM. On ask, it creates the approval (it is the only writer of approvals), receives decisions from the Platform API (step-up auth for high risk) or the Channel Gateway (low risk only for SMS/email), and signals the Temporal workflow. An approved delegation or handoff starts a child workflow under the target agent's own grants. It applies taint tracking to untrusted data (skipped for approved retries), and treats each agent as its own principal, authenticated by its SPIFFE identity. A tool the registry reports as paused (a changed MCP tool awaiting approval) or whose connection needs reconnecting is blocked with that reason (tool_paused, connection_needs_reconnect). Filing a skill proposal (skills@1 propose) is allowed only in an attended task started by the user: not from a routine, not after a hop, not from a delegated task. It appends a tool.outcome event (call shape as argument names only, status, error class, duration) for each dispatched or blocked tool call, best effort.
<!-- generated:end comp:policy-engine -->


<!-- generated:start comp:secrets-vault -->
- **Secrets Vault** (`secrets-vault`) - storage component. Holds all credentials (model provider keys, OAuth refresh tokens, API keys for user MCP servers and HTTP tools, browser login credentials) under per-user encryption keys. Secrets are referenced by handle (e.g. cred:amazon) and only injected at the Egress Proxy after the action is decided; the Connector Runner holds no secrets. A connection's credential is conn.<id>, written only by the OAuth Broker. Payments use tokenised methods, never raw card numbers.
<!-- generated:end comp:secrets-vault -->




<!-- generated:start comp:web-app -->
- **Web App** (`web-app`) - frontend component. The user's browser console for their team of agents: chat with any agent by @handle (or the default coordinator), create and edit agent definitions in a form or YAML editor with versioned deploys and rollback, attach tools and register MCP servers, and grant them per agent. It also shows the shared task board, approval cards with the exact action, per-agent memory (view, edit, delete), the readable audit timeline, per-agent dashboards (tasks, approval rate, guard blocks, token and VM spend, errors), and the live VM take-over view. An account Settings modal (tabs: Account, Appearance, Notifications, About) holds model providers, channel linking and linked identities, theme information and per-agent notification preferences; each settings row has a stable id and /settings#<id> deep-links to it. Settings can delete the record of a revoked secret, and the window is wider. Account-menu pages: Lessons (/brain: lessons grouped by tool or program; pin, edit, delete, pause a group; per-agent brain modes; thresholds with locks; stats), Connections (listed apps with OAuth sign-in and a write switch, pasted-key connections, custom MCP connectors with a review step, a list of changed tools to approve, reconnect notices; /oauth/callback finishes a sign-in), Skills (history and rollback, reach badge, per-agent opt-outs and a per-agent switch for proposing skills, off by default) and Review (skill proposals the agent filed, with a diff to accept, edit, reject or widen; the pending count shows in the account menu). Replies on finished tasks carry a thumbs up and down, and a note when a lesson was served.
<!-- generated:end comp:web-app -->

<!-- generated:start cap:system-intent -->
## System Intent

A multi-user, hosted and self-hostable platform where each user runs a team of long-lived agents they define themselves. Every agent has a versioned declarative definition (role, instructions, model, tools, MCP servers, permissions, triggers), an immutable ID, a globally unique @handle the user can address in any channel, its own sandboxed VM and its own service identity. Agents collaborate by delegating, messaging, reviewing and handing off work, and keep working between conversations on schedules, events and a read-only proactive mode. Users connect outside apps from a catalogue of reviewed connectors (such as GitHub, with OAuth sign-in) or register their own MCP servers by hash; a custom-server tool whose input schema changes stays paused until the user approves the change. Users also keep a library of versioned skills: short how-to notes, some built in, that agents read on demand and may propose changes to. Principles: (1) agents are persistent, model sessions are disposable; (2) state is durable - every task is a resumable, auditable, cancellable workflow; (3) LLM output is never authority - every side effect, including inter-agent primitives, passes through a Rust Policy Guard no agent can modify, and credentials are injected only by the Egress Proxy after the guard has signed the action; only the OAuth Broker writes connection credentials; (4) tenants are isolated - every tenant-owned row carries user_id under row-level security; (5) memory is a separate system agents read and propose to; an optional offline learner (the brain) turns tool outcomes into lessons that give agents knowledge, never permission, as untrusted, taint-bound text; (6) intelligence is replaceable behind one Model Gateway; (7) human-in-the-loop by default with full audit. v1 deployment scope: multi-tenant hosted service built only from self-hostable dependencies (Postgres with pgvector, Temporal, HashiCorp Vault, S3-compatible object storage such as MinIO, an OIDC identity provider such as Keycloak, Firecracker VMs; managed sandboxes such as E2B may later be added as an optional adapter), so the same deployment runs on a single self-hosted cluster. Services and agents use SPIFFE ids in mTLS certificates; SPIRE is optional and issues only per-agent certificates. Non-goals v1: own frontier model, local-machine control, cross-organisation shared agents, confidential VMs.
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

### Analogy

A fix seen in at least 3 programs, each with its own lesson, offered after an error only, with exact names. Generic fixes such as --force, -f, sudo or --yes never link.

### Approval

A human decision that policy requires before a specific action executes. It is bound to that action's Action Hash, and only the Policy Guard writes it. A decision on a high-risk action needs step-up authentication; SMS and email replies can only approve low-risk actions.

**Lifecycle:** pending → approved | denied | expired; the owning task waits in waiting_approval meanwhile. Once approved, the guard issues an Execution Token for the matching hash only.

### Band

The range a threshold may move in: from its floor (the lowest allowed value) to its ceiling. The tuner never steps outside it. The retest rate may move either way inside 5..20; the others start at their floor.

### Brain

The optional offline learner inside the Memory & Context Engine. It turns recorded tool outcomes into lessons for one user. It gives knowledge, never permission, and never changes a grant or a policy. It is off unless the operator runs its job and the user turns a mode on.

### Brain Mode

How the brain acts for one agent: off (nothing recorded or served), shadow (records what it would have served) or on (serves lessons). The agent's own setting wins over the user default; no setting means off.

**Structure:** user_id, agent_id?, mode (off | shadow | on)

### Built-in Skill

A skill shipped with the platform and present for every user, such as report-from-files and check-before-done. The user may edit its text or reset it to the shipped text; the key stays fixed.

### Call Shape

The names that identify a kind of tool call without any values: tool, optional program, optional subcommand and the sorted argument names.

**Structure:** tool, program?, subcommand?, argument names

### Change Review

The step that stops a changed custom-server tool running unreviewed. A refresh finds new, changed or removed tools. A changed input schema pauses that tool; a changed description does not. The user approves by hash and sets risk classes.

### Check-and-Set Refresh

How the OAuth Broker renews tokens: a Vault KV check-and-set write, so a revoke or a new sign-in during a refresh wins over the refreshed token.

### Checkpoint

A persisted snapshot of a task's progress (completed steps, intermediate results) that lets work resume in a new reasoning session after interruption.

### Connection

A user's link to one outside app: provider, host, sign-in kind (pasted key or OAuth), scopes, status and a reference to the held credential. The OAuth Broker stores the credential in the vault; the Egress Proxy injects it. Connecting grants nothing to any agent.

**Structure:** id, user_id, provider, name, host, auth_kind (api_key | oauth), scopes, status, write_enabled, vault_ref, mcp_server_id

**Lifecycle:** active -> needs_reconnect (refresh failed) or revoked (final). Reconnecting starts a fresh sign-in and a new connection.

### Correctness Signal

A judgement of how a task went. Kinds: denied, takeover, task_failed, feedback_down, feedback_up, check_failed, check_passed. A lesson whose served tasks go bad clearly more often than the user's usual tasks is demoted one state.

### Custom Connector

A user's own remote MCP server. The user previews its tools, lint findings and a hash, and registers by that hash. If the server changed since the preview, registration is refused.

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

A per-agent permission on a tool, MCP tool or collaboration primitive, with mode allow, approve or deny and optional limits. Attaching a tool to a definition never implies a grant. Connecting an app grants nothing by itself: the user grants an agent a connection's tools, read-only by default.

**Structure:** agent_id, user_id, tool_id or mcp_tool, mode, limits

### Handle

A globally unique, human-readable address for an Agent, made of the owner's username prefix and a user-chosen suffix (e.g. @glenn-research). Mention parsers in every channel resolve it to the agent ID. Only messages from verified identities of the owning user count as instructions; anything else addressed to a handle is untrusted content.

**Lifecycle:** It is assigned when the agent is created and can be renamed. An old handle stays reserved for 30 days and redirects to the agent.

### Health Comparison

The stats view comparing tasks that had a lesson served with tasks that did not: count and bad count for each. It describes only and grants nothing.

### Lesson

A learned note about a kind of tool call: a fix, an order, a substitute, a dead end or a cheaper way. It stores the fix as names, never values, and is not a Memory Record. The shown text is built from the fix unless the user edited it. The user can pin, edit, delete or pause its group.

**Structure:** id, user_id, shape key, kind, fix (names only), user_text?, state, evidence counts, deleted_at?

**Lifecycle:** candidate -> active -> strong -> archived. Demoted one state after 2 followed failures in a row, or a bad-signal rate well above the user's usual rate once 5 tasks were served. Archived after 60 unused days by default; comes back on new confirming evidence. Pinned lessons are never demoted or archived. Deleting leaves a tombstone so it is not relearned.

### Listed Connector

A connector shipped as reviewed release data (for example GitHub): endpoint, scopes, sign-in URLs and a pinned tool list with risk classes. Connected by OAuth sign-in. Tools are pinned from the data and re-pinned when it changes; they are never paused.

### Lock

A user's hold on one threshold. The tuner skips a locked threshold until the user unlocks it.

### Marker

The note in a conversation thread saying a lesson was served: a brain.lesson_served event shown on the reply turn.

### Memory Record

A canonical, inspectable and user-correctable fact, scoped as agent-private, team-shared or user-profile, that records which agent wrote it and from what source and trust level. It is distinct from interaction history and from task execution state. Lessons are not memory records; the brain keeps them in its own schema.

**Structure:** id, user_id, scope, agent_id, kind, content, source, trust, confidence, embedding, updated_at

**Lifecycle:** It is proposed by agents or consolidation and written only by the Memory & Context Engine. The user can correct or delete it, and a newer record can supersede it. Records from untrusted sources never become standing rules without user confirmation.

### Paused Tool

An MCP tool version that is paused because its input schema changed and is not approved yet. The Policy Guard blocks it with reason tool_paused. Other tools of the same server stay live.

**Lifecycle:** Approval adds a new approved version; the paused version stays paused. It returns to approved only if a refresh finds the server's schema matches it again. A tool gone from the server is revoked.

### Policy Rule

A user-scoped rule the Policy Guard evaluates, such as a standing approval, a deny or an always-ask entry. The guard evaluates in this order: always-ask entries, then hard rules (risk class, scopes, domains, spend, rate), then user rules resolved deny → ask → allow across scopes, then the agent's mode (e.g. proactive is read-only), then the intent judge. Always-ask entries cannot be overridden by any rule.

**Structure:** id, user_id, scope (user / agent / tool), conditions, mode (allow / ask / deny), always_ask, expires_at

### Proactivity Scope

A user-defined boundary on agent-initiated work: which triggers may start tasks, what actions are allowed, spending/model budgets, and notification policy.

### Reasoning Session

A short-lived, disposable invocation of one or more model calls by an Agent Worker to advance one step of a Task.

**Lifecycle:** Started by the orchestrator for a task step; builds context, calls models, requests actions, writes a checkpoint, then ends. Never resumed - the next step starts a fresh session from the checkpoint.

### Roll-up

A parent lesson added at the shared parent key when lessons under sibling keys hold the same fix. The children stay and still win where they exist. If a served roll-up is followed and fails under a child's key, that key is excluded from it. Roll-ups are never served before a call and never used for analogies.

### Served Lesson

A lesson that reached an agent in mode on, or was recorded in shadow mode, or was withheld to retest it (dead ends only, 1 in 10 by default). After a tool error at most 2 lessons and 1 analogy are served; before a call at most 1 strong or pinned lesson on the exact key, once per task. Always wrapped as an untrusted record, never as an instruction.

**Structure:** id, user_id, lesson_id, task_id, agent_id, mode, stage, withheld, followed, worked, matched_own_recovery, analogy

### Shadow Replay

The dry run for agents in shadow mode: for each new tool outcome it records which lessons it would have served, so the user can judge the brain before turning it on.

### Shape Key

The key a lesson is filed under. Keys form a ladder from general to specific: tool, program, subcommand, shape. Lookups try the most specific key first.

### Skill

A short how-to note, owned by one user and keyed by name, that the user's agents read on demand with skills@1:read. A skill is user-wide unless scoped to one agent, and any agent can be opted out of it. Reading a skill grants no action.

**Structure:** user_id, key, builtin, name, description, instructions, scope_agent_id?, updated_at

**Lifecycle:** Created or edited by the user on the Skills page, or by accepting an agent's Skill Proposal. Every save appends an immutable version (origin user, agent_proposal, rollback or reset); the user can restore an earlier one. A deleted custom skill keeps its history.

### Skill Proposal

An agent's request to create or update a skill, filed with skills@1:propose. Nothing changes until the user accepts it; the user may edit the texts first. A new skill accepted this way is scoped to the proposing agent until the user widens it. At most 3 pending per agent. The Policy Guard allows propose only in an attended task the user started, with no hop and no delegation.

**Structure:** id, user_id, agent_id, key, kind (new | update), name, description, instructions, base_hash?, from_outside_content, status

**Lifecycle:** pending -> accepted | rejected. Accept is refused if the base skill changed, is gone, the key is taken or the skill limit is reached.

### Task

A durable unit of work owned by one agent, run as one Temporal workflow and shown on the team task board. It starts from a direct address, a schedule, an event trigger or a delegation.

**Structure:** id (ULID), user_id, owner_agent_id, parent_task_id, requested_by (user or agent), mode (normal | proactive), goal, status, workflow_id, checkpoints, linked events and approvals

**Lifecycle:** queued -> running -> (waiting_approval | paused) -> running ... -> done | failed | cancelled. Survives restarts; interrupted running tasks are re-queued from the last checkpoint.

### Task Feedback

The user's thumbs up or down on a finished task, stored once per task as a task.feedback event. The first vote wins; a task that is not finished refuses feedback.

**Structure:** taskId, threadId, agentId, verdict (up | down)

### Tenant

A platform user account and everything it owns: agents, tools, MCP servers, grants, rules, tasks, memory and audit. Every tenant-owned row carries user_id and is isolated by Postgres row-level security.

### Threshold

A number the brain uses to decide when a lesson moves up, is demoted, is archived or is served. Each user has their own set. Every change is logged with a reason.

**Structure:** user_id, name, value, floor, ceiling, locked, reason, updated_at

**Lifecycle:** Starts at the default. A weekly tuner may move it one step inside its band, and keeps the step only if a shadow replay is no worse. The user may lock it.

### Tool Outcome

A record of how one tool call ended: the call shape (argument names, never values), status ok, error or blocked, error class, taint, and when known the duration and result size. Stored as a tool.outcome event. Lessons are learned only from these.

**Structure:** taskId, agentId, toolRef (with version), action, requestId, decisionId?, callShape, status, errorClass, taint, durationMs?, resultBytes?, selfReported?

**Lifecycle:** Written once when the call ends, by the Policy Guard, the Computer Runtime, or the Agent Worker for tools it runs itself (selfReported). Never changed.

### Write Enabled

A flag on a connection: the user signed in with write scopes. Without it the OAuth Broker asks only for read scopes, and a write-class grant on that connection's tools is refused. Custom servers are not gated by it.
<!-- generated:end cap:definitions -->


<!-- generated:start comp:agent-registry -->
- **Agent & Tool Registry** (`agent-registry`) - backend component. Owns user-defined agents: JSON-Schema-validated, immutable versioned definitions; immutable ULID agent IDs; globally unique @owner-handle handles (renameable, old handle reserved and redirecting for 30 days); templates; SPIFFE workload identities; and agent_request approvals - only a user's approval creates a persistent agent. A new definition version is deployed with its eval status recorded as not_required; no eval gate blocks a deploy, and rollback re-pins the previous version. Also registers catalogue tools, user HTTP and prompt tools and user remote MCP servers as immutable versions with a per-action risk class (read, write-reversible, write-irreversible, spend), and lints descriptions for injection. A custom MCP server is previewed through the Policy Guard and registered by the hash of what the user reviewed; a listed connector (shipped data such as GitHub) pins its reviewed tool set without introspection and is re-pinned when that data changes. A refresh sweep (hourly by default) re-introspects custom servers: a removed tool is revoked at once, a tool whose input schema changed is paused (the guard blocks it) while the others stay live, and the change waits for the user to approve it by hash. It also owns the connection records (tools.oauth_connection: status active, needs_reconnect or revoked; write_enabled), is the only writer of them, and refuses tools whose connection needs reconnecting. Tool lists are served lazily per task (tool search). Canvas-level merge: in code this is still two deployments (services/agent-registry owning the registry schema, services/tool-mcp-registry owning the tools schema) sharing the registry/v1 proto package.
<!-- generated:end comp:agent-registry -->


<!-- generated:start comp:connector-runner -->
- **Connector Runner** (`connector-runner`) - backend component. A separate TypeScript service, outside every agent VM and untrusted, that runs first-party and vetted MCP connectors, user HTTP tools and calls to user-registered remote MCP servers. It executes only actions forwarded by the Policy Guard with a valid Execution Token. It holds no secrets: every outbound call goes through the Egress Proxy, which injects the credential. It also performs MCP tools/list introspection for the Tool & MCP Registry. Its outputs are tagged untrusted before they reach agent context.
<!-- generated:end comp:connector-runner -->

<!-- generated:start comp:egress-proxy -->
- **Egress Proxy** (`egress-proxy`) - gateway component. The only route to the internet from Agent VMs, the Code Tool Sandbox and the Connector Runner, and the only component that injects credentials. It is a Rust deployment unit. Each request must carry a single-use Execution Token signed by the Policy Guard. The proxy verifies the signature, expiry, jti replay and the destination, then resolves the credential handle (e.g. cred:amazon) from the Secrets Vault and injects it. Requests without a token may reach only the per-agent read-only domain allowlist, with no credentials. It enforces domains and tokens only; recipient checks happen in the Policy Guard against structured arguments. It also forwards task-scoped presigned uploads and downloads to Files & Artifacts. It never exposes secrets to the caller.
<!-- generated:end comp:egress-proxy -->

<!-- generated:start comp:oauth-broker -->
- **OAuth Broker** (`oauth-broker`) - backend component. Holds the credentials behind a user's connections to outside apps and is the only writer of connection credentials (Vault creds/conn.<id>, refresh records under oauth/conn.<id>); Platform API is its only caller. It stores pasted API keys; runs OAuth authorization-code + PKCE sign-in for listed connectors at read scopes, adding write scopes only when the user asks for write; renews access tokens before expiry with Vault check-and-set so a revoke or new sign-in wins; sets a connection to needs_reconnect when the provider refuses the refresh token; and on disconnect deletes the stored credential and marks the connection revoked in the registry. The Egress Proxy, never the broker or an agent, injects the credential into a call.
<!-- generated:end comp:oauth-broker -->





<!-- generated:start comp:identity-provider -->
- **Identity Provider** (`identity-provider`) - gateway component. Self-hostable OIDC provider for user authentication, including step-up (WebAuthn) for high-risk approvals, and for verifying the channel identities linked to each user (Slack ID, email, phone).
<!-- generated:end comp:identity-provider -->

<!-- generated:start comp:platform-api -->
- **Platform API** (`platform-api`) - backend component. Authenticated read/write API for the web and mobile apps (deployment unit: own TypeScript service). It serves the task board, memory (via the Memory & Context Engine, the only memory writer), agent CRUD and deploys (via Agent Registry), tool, MCP and policy-rule registration (via the Agent & Tool Registry and Policy Guard), approval decisions (forwarded to Policy Guard, which alone writes approvals; high-risk decisions need step-up auth), presigned artifact URLs, and the VM take-over stream proxy. It also serves the user's connections to outside apps (pasted-key connections, listed connectors with OAuth sign-in and a write switch, custom MCP connectors with preview and review by hash, per-tool change review, per-agent connection grants), the brain pages (lessons, groups, modes, thresholds, stats; proxied to the Memory & Context Engine), a thumbs up or down on a finished task (task.feedback), skills (version history and rollback, reach, proposals the user accepts, rejects or widens) and secrets, including deleting a revoked secret's record to free its name. Every query is scoped to the caller's user_id.
<!-- generated:end comp:platform-api -->

<!-- generated:start comp:temporal -->
- **Temporal** (`temporal`) - queue component. Self-hosted durable workflow engine: one workflow per task, delegations as child workflows, approvals and waits as timers. Its history exists only to execute workflows; it is not the audit trail.
<!-- generated:end comp:temporal -->

<!-- generated:start comp:spire -->
- **SPIRE (workload identity)** (`spire`) - custom component. Optional issuer of per-agent workload identities. Agent Runtime registers an entry per agent (spiffe://magnet.local/agent/<id>; infra/spire, services/agent-runtime/src/spire-entries.ts), and Agent Instances fetch those SVIDs through the SPIRE agent's Delegated Identity API to authenticate each agent to Policy Guard. SPIRE does not issue service certificates (see the group's Cross-cutting note). Its upstream authority is the same CA that Policy Guard trusts.
<!-- generated:end comp:spire -->

<!-- generated:start comp:channel-provider-apis -->
- **Channel Provider APIs (Slack, Teams, Twilio, SMTP)** (`channel-provider-apis`) - custom component. Third-party messaging providers (Slack, Microsoft Teams, Twilio SMS, Mailgun/SMTP email). Inbound traffic is untrusted and signature-verified by Channel Gateway; outbound delivery only to user-owned destinations.
<!-- generated:end comp:channel-provider-apis -->
