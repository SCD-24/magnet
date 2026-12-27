<!-- generated:start cap:glossary-intro -->
# System Intent & Glossary

The overall outcome this system exists to achieve, the canonical component names projected from the architecture canvas, and the authoritative business vocabulary. Treat these terms as carrying their defined meaning throughout the project.
<!-- generated:end cap:glossary-intro -->

<!-- generated:start cap:components-heading -->
## Components

Canonical component names projected from the architecture canvas.
<!-- generated:end cap:components-heading -->

<!-- generated:start comp:agent-orchestrator -->
- **Agent Control** (`agent-orchestrator`) - backend component. Trusted control card that owns agents and tools and runs their task workflows. Code: services/agent-runtime, services/task-scheduler, services/agent-registry, services/tool-mcp-registry (four deployments).
<!-- generated:end comp:agent-orchestrator -->

<!-- generated:start comp:agent-worker -->
- **Agent Execution** (`agent-worker`) - backend component. Untrusted execution card: everything that runs agent steps and tool calls outside the VMs. Code: services/agent-worker and services/connector-runner (two deployments).
<!-- generated:end comp:agent-worker -->

<!-- generated:start comp:artifact-store -->
- **Files & Artifacts** (`artifact-store`) - storage component. Object storage for file artifacts, the team-scoped shared workspace (each item with an owner and ACL), agent VM snapshots and full task transcripts.
<!-- generated:end comp:artifact-store -->


<!-- generated:start comp:computer-runtime -->
- **Agent VMs** (`computer-runtime`) - custom component. One VM per user by default, shared by that user's agents: each agent runs as its own Linux user with its own Xvfb + x11vnc desktop, private home and Chromium profile, and the agents on the VM share /shared. An agent can be opted into its own isolated VM, which mounts /shared only when the user turns shared_enabled on (built, #180; placement is resolved by computer-runtime from computer.agent_settings, never by the caller). A VM is created on first use (an agent's first computer action or the user's first live view) and idles down: paused after 10 min, hibernated after 2 h, archived to cold storage after 30 days, except that a RUNNING VM stays awake while a background program's owner has an unfinished task and the daemon reports a running program, or while the daemon reports running a program whose keep-awake check time (set by start_program's keep_awake_minutes or renewed by keep_program_awake) is not yet due, is due but not yet asked, or was asked less than the grace time ago (PROGRAM_KEEP_AWAKE_GRACE_SECS, 15 min by default), or while an agent has a pending program wake (wake_when with a program) that has not fired, reached its deadline or been marked by a restart; a timer wake never holds or wakes a VM. When the check time comes and the owner has no unfinished task, computer-runtime appends one computer.keep_awake_check_due event (trust system) for the owner; a check left unanswered for the grace time ends the hold, and an owner whose programs must stop never holds. An agent can run background programs in its VM: transient units in their own PID namespace, with a per-agent cap and memory limit, loopback ports 41000-48999 and no unix sockets (except in desktop mode); by default a program has no display, but StartProgram.display gives it its own hidden, TCP-only Xvfb, separate from the agent's desktop, and StartProgram.desktop runs it on the real desktop display, where every start asks the user; they do not restart after a cold boot. computer-runtime (Rust gRPC, mTLS with SPIFFE ids) owns the VM lifecycle (starting, running, paused, hibernated, archived, failed), the control lock, the live-view RFB relay for the Platform API, the shared-file RPCs, and action execution: it runs an agent action only for agent-worker and only after verifying the Policy Guard's Execution Token and claiming the decision. The shared-file RPCs (PutSharedFile, CommitSharedFile, MoveSharedFile, DeleteSharedFile, ListSharedChanges) are called by the in-VM daemon itself, authenticated as spiffe://magnet.local/vm/<vm_id> and relayed host-side over vsock port 4241 to computer-runtime's gRPC port; this daemon-to-runtime sync is the VM's only call into computer-runtime, scoped to its own VM's /shared, and it never reaches the Platform API, Postgres or other control-plane services. It records which agent owns programs on which VM, and on agent delete, archive or placement change stops them itself with no Guard token (StopAgentPrograms; a sleeping VM at next wake), and asks ListAgentPrograms whether any still run. When a task ends, agent-runtime asks it to remove that task's scratch folder (~/scratch/<task_id> in the agent's home), and it calls the daemon's ClearTaskScratch with no Guard token; a VM that is not running is not woken and gets the clear once it runs again. The Rust in-VM daemon (vm-daemon) accepts calls only from computer-runtime. Built: the Firecracker driver on KVM hosts (jailer, a network namespace per VM, vsock as the only path in or out, snapshots and a cold-storage archive). It is the default in the Compose stack; the in-memory fake driver remains for tests and hosts without KVM (VM_DRIVER=fake). Each cold boot mints the guest a leaf certificate (spiffe://magnet.local/vm/<vm_id>, 30 days) from the vm-issuer CA, delivered on a read-only config drive mounted at /etc/magnet; the VM is cold-booted to renew it near expiry. E2B or Modal later as an optional managed adapter. Built: Policy Guard signs an Ed25519 Execution Token for each action it allows computer-runtime to run; computer-runtime verifies it, and the VM daemon verifies it again for actions sent to the VM. The VM holds no credentials. Planned (Set 9): desktop browsing through the Egress Proxy (CONNECT).
<!-- generated:end comp:computer-runtime -->

<!-- generated:start comp:connected-apps -->
- **External Services** (`connected-apps`) - custom component. Third-party services outside the system boundary. All are untrusted.
<!-- generated:end comp:connected-apps -->

<!-- generated:start comp:event-ingestion -->
- **Ingress Gateway** (`event-ingestion`) - gateway component. Single ingress card for everything entering the system from users and outside providers. Code: services/event-ingestion and services/channel-gateway (two deployments).
<!-- generated:end comp:event-ingestion -->






<!-- generated:start comp:model-gateway -->
- **Model & Memory Services** (`model-gateway`) - backend component. Trusted card for model access and agent memory. Code: services/model-gateway and services/memory-engine (two deployments).
<!-- generated:end comp:model-gateway -->

<!-- generated:start comp:operational-store -->
- **Postgres** (`operational-store`) - database component. The single PostgreSQL instance holding all relational state. It is split into schemas, each owned by one component's role, and other components get read-only roles only where an edge allows it. Every tenant-owned row carries user_id and is isolated by row-level security.
<!-- generated:end comp:operational-store -->

<!-- generated:start comp:policy-engine -->
- **Policy Guard** (`policy-engine`) - backend component. A separate Rust service (its own deployment unit) that no agent can modify, sitting between the runtime and every side effect: tool calls, egress, and inter-agent primitives (delegate, message, request_review, handoff, broadcast, agent_request). For each proposed action it computes the canonical Action Hash, then evaluates in a fixed order: (1) always-ask entries, which no rule can override; (2) hard rules: risk class, connector scopes, domain and recipient allowlists checked against structured arguments, spend and rate limits, and collaboration limits (can_delegate_to, accepts_tasks_from, hop limit, depth cap); (3) user policy rules, resolved deny → ask → allow across user, agent and tool scopes; (4) the task's mode (proactive tasks are read-only); (5) the intent judge, called over gRPC on a dedicated Model Gateway quota. The judge can only tighten an outcome, and if it is unavailable the guard fails closed to ask. Exceptions: a user allow rule that resolves to allow skips the judge (taint still applies), and a READ action on the internal computer destination is allowed without the judge after the user rules; and on an approved retry (the action already carries a user approval), a judge ask or unavailable result becomes allow and taint is not applied, because the user has already decided that action. Every decision is written to policy_decision and the Event Log. On allow, it issues a single-use, signed Execution Token bound to the hash and forwards the action to the Connector Runner, Code Tool Sandbox or Agent VM. On ask, it creates the approval (it is the only writer of approvals), receives decisions from the Platform API (step-up auth for high risk) or the Channel Gateway (low risk only for SMS/email), and signals the Temporal workflow. An approved delegation or handoff starts a child workflow under the target agent's own grants. It applies taint tracking to untrusted data (skipped for approved retries; a files@1:view adds no web label when the task was started directly by the user (hop 0, depth 0, no routine, not a sub-agent) and the database shows its starting event is the user's own web-app message.received carrying a source 'paste' reference to exactly that path, version and sha256, with the stored file still that version and text/plain), and treats each agent as its own principal, authenticated by its SPIFFE identity. A tool the registry reports as paused (a changed MCP tool awaiting approval) or whose connection needs reconnecting is blocked with that reason (tool_paused, connection_needs_reconnect). Filing a skill proposal (skills@1 propose) is allowed only in an attended task started by the user: not from a routine, not after a hop, not from a delegated task. It appends a tool.outcome event (call shape as argument names only, status, error class, duration) for each dispatched or blocked tool call, best effort.
<!-- generated:end comp:policy-engine -->


<!-- generated:start comp:secrets-vault -->
- **Secrets Vault** (`secrets-vault`) - storage component. Holds all credentials (model provider keys, OAuth refresh tokens, API keys for user MCP servers and HTTP tools, browser login credentials) under per-user encryption keys. Secrets are referenced by handle (e.g. cred:amazon) and only injected at the Egress Proxy after the action is decided; the Connector Runner holds no secrets. A connection's credential is conn.<id>, written only by the OAuth Broker. Payments use tokenised methods, never raw card numbers.
<!-- generated:end comp:secrets-vault -->




<!-- generated:start comp:web-app -->
- **Web App** (`web-app`) - frontend component. The user's browser console for their team of agents: chat with any agent by @handle (or the default coordinator), create and edit agent definitions in a form or YAML editor with versioned deploys and rollback, attach tools and register MCP servers, and grant them per agent; preview, apply, remove and save setups (bundles of tool actions, skills and a sub-agent setting) on any agent and point templates at one. It also shows the shared task board, approval cards with the exact action, the readable audit timeline, per-agent dashboards (tasks, approval rate, guard blocks, token and VM spend, errors), and the live VM take-over view. An account Settings modal (tabs: Account, Appearance, Notifications, About) holds model providers, channel linking and linked identities, theme information and per-agent notification preferences; each settings row has a stable id and /settings#<id> deep-links to it. Settings can delete the record of a revoked secret, and the window is wider. Account-menu pages: Lessons (/brain: lessons grouped by tool or program; pin, edit, delete, pause a group; per-agent brain modes; thresholds with locks; stats), Connections (listed apps with OAuth sign-in and a write switch, pasted-key connections, custom MCP connectors with a review step, a list of changed tools to approve, reconnect notices; /oauth/callback finishes a sign-in), Skills (history and rollback, reach badge, per-agent skill settings (on, off or from a setup, and the tool actions a skill is missing), per-user defaults for new agents, and a per-agent switch for proposing skills, on by default) and Review (skill proposals the agent filed, with a diff to accept, edit, reject or widen; the pending count shows in the account menu). Replies on finished tasks carry a thumbs up and down, and a note when a lesson was served. A Plans tab on the panel of an agent that has development plans shows each plan (tasks by wave, self-run checks, reviews with their commit range, findings, notes and decisions, the repo map, model rounds and tokens); there the user approves a plan marked risky, clears a risk flag and acknowledges a blocking finding closed with a reason, and the conversation a waiting plan belongs to says so. Settings has a 'Search and memory' section where the user chooses whether agents also search by meaning (off until they turn it on; then the deployment's embedding model or an own one) and sees what is indexed; the agent panel has 'Pinned knowledge', a small set of documents given to that agent whole in every task, each untrusted until the user vouches for it. Both appear only when the deployment has retrieval on.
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

A human decision that policy requires before a specific action executes. It is bound to that action's Action Hash, and only the Policy Guard writes it. A decision on a high-risk action needs step-up authentication; SMS and email replies can only approve read-only actions; Slack and Teams replies can also approve reversible writes.

**Lifecycle:** pending → approved | denied | expired; the owning task waits in awaiting_approval meanwhile. approved → consumed when the guard allows the matching action. It then issues an Execution Token for the matching hash only. By itself the approval does not authorise a different action, but some approvals also open a wider permission. Approving an agent message that was held because of taint also lets later held messages of the same chain through to members of the same room, until that approval expires. With `GATE_MODE=enforce` (the shipped setting), approving a network destination card, or approving an action for the run, allows its host for the tool calls of that run and for all traffic of that agent from its computer, while the run is live and for at most 24 hours. Only a read or a reversible write with an exact host can be approved for the run. If the user also chooses to always allow the action, a standing rule is created where the action allows one.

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

A short-lived token, signed by the Policy Guard, that authorizes exactly one action. computer-runtime and the VM daemon verify it before they act. The Connector Runner passes it on to the Egress Proxy, which verifies it and only then injects a credential. Traffic from an agent's computer carries no token; there the proxy adds a secret by the rules under Secret and Secret Window.

**Structure:** jti, agent_id, user_id, action_hash, destination, credential_handle, expires_at

**Lifecycle:** It is issued by the guard when the action is allowed, or after the matching approval. It is single-use: its jti is recorded on use and rejected on replay. It expires within seconds to minutes.

### Grant

A per-agent permission on a tool, MCP tool or collaboration primitive, with mode allow, approve or deny and optional limits. Attaching a tool to a definition never implies a grant. Connecting an app grants nothing by itself: the user grants an agent a connection's tools, read-only by default.

**Structure:** agent_id, user_id, tool_id or mcp_tool, mode, limits

### Handle

A globally unique, human-readable address for an Agent, made of the owner's username prefix and a user-chosen suffix (e.g. @alex-research). Mention parsers in every channel resolve it to the agent ID. Only messages from verified identities of the owning user count as instructions; anything else addressed to a handle is untrusted content.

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

**Structure:** id (ULID), user_id, owner_agent_id, parent_task_id, requested_by (user or agent), mode (normal | proactive), goal, status, workflow_id, routine_id, work_item_id, correlation_id, unattended, checkpoints, linked events and approvals

**Lifecycle:** queued -> running -> (awaiting_approval | awaiting_control | awaiting_delegations) -> running ... -> done | failed | cancelled. Survives restarts: the workflow resumes from the last checkpoint, and the status does not go back to queued.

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

## More terms

These terms are written by hand from the code. The canvas does not have them.

### Account Erasure

A user's request to delete their account. Filing or cancelling it needs a fresh step-up.

**Structure:** registry.erasure_request: state, grace_until

**Lifecycle:** pending → cancelled. The grace period is at least 14 days, and the user can cancel only while the request is pending. The states running and done exist in the schema, but no code sets them yet.

### Agent Budget

A daily and a monthly spend limit for one agent. The user can also set a default. Once a limit is reached, the Agent Worker refuses the agent's next step.

**Structure:** runtime.agent_budget, runtime.agent_budget_default

### Check

A command that proves a repository works, such as its tests. The user approves each command before magnet runs it. Its tier is `setup`, `fast` or `slow`.

**Structure:** runtime.repo_check, runtime.repo_check_proposal

**Lifecycle:** A proposal is pending until the user approves or rejects it. An approved command becomes a check of the repository.

### Computer Wake

A request by an agent to be started again later: after a time, or when one of its background programs stops.

**Structure:** computer.agent_wake: kind (timer | program), note, deadline_at

**Lifecycle:** pending → fired, with the reason condition, timeout, vm_restarted or cancelled. The user can cancel a pending wake.

### Decision Record

A decision an agent wrote down in a thread. The table also allows the source `user`, but nothing writes such a record yet.

**Structure:** runtime.decision_record: thread_id, agent_id, text, source, taint

### Embedding Choice

The user's setting for semantic search over memory, history, skills and files: `default`, `off` or `custom` with a chosen provider and model.

**Structure:** memory.retrieval_setting

### Index Chunk

A piece of a memory, a conversation turn, a skill or a file, stored so that agents can search it. Its scope limits which agents can find it.

**Structure:** memory.index_chunk: source, scope, trust, taint

### Pin

A document the user attached to one agent. It is a snapshot, stored whole and given to the agent as context.

**Structure:** memory.agent_pin

**Lifecycle:** Untrusted until the user marks it trusted.

### Plan

The record of a code change in one repository: the goal, the tasks, the checks, the reviews and the gate.

**Structure:** runtime.plan and the runtime.plan_* tables

**Lifecycle:** open, paused, needs_user, ready_to_ship; ends as shipped or abandoned.

### Room

A shared conversation of the user and up to 8 agents. A user message starts the first member it mentions, or every member with `@everyone`. Without a mention it starts the lead, or the members if the room has no lead, up to `ROOM_MAX_WAKES_PER_MESSAGE` (3 in the code; Compose and Helm set 6). The `wake` setting counts only in a room without a lead, when a message mentions someone but no member: then the members set to `all` start.

**Structure:** runtime.room, runtime.room_member (wake: mention | all)

**Lifecycle:** active → archived. Only an archived room can be deleted.

### Room Lead

The member agent that acts for the room when no agent is named. The lead of a room with two or more agents can be changed but not cleared; a room with one agent can have none.

**Structure:** runtime.room.lead_agent_id

### Room Pause

A stop on new agent work in a room, set by the user or caused by a limit on agent messages. Wakes that arrive meanwhile are held.

**Lifecycle:** paused → resumed. Resuming starts the agents that were held.

### Routine

A prompt that an agent runs on a schedule or on an event. The result goes to the chat, to a room or only to the run history.

**Structure:** scheduling.routine: kind (schedule | event), cron, timezone, event_filter, prompt, delivery

### Routine Grant

The commands, hosts and limits the user approved for unattended runs of one routine. It is bound to the exact routine (agent, kind, event filter and prompt) by a hash. Only with `ROUTINE_GRANT_MODE=enforce` does the Policy Guard refuse an `exec`, `run_job` or `start_program` outside it, or with no grant at all. A grant never lifts the block on high-risk actions in unattended runs, which applies in every mode: it refuses `exec_root`, and `start_program` except to restore a recorded program after a computer restart. So a grant that lists `start_program` does not make it run unattended. The shipped default, `shadow`, only logs what it would refuse; unset means off. The Guard checks the commands, the expiry and the time limit. The hosts and the CPU, memory and process limits are stored but not enforced.

**Structure:** scheduling.routine_grant: spec_hash, commands, hosts, limits, expires_at

**Lifecycle:** active → expired | revoked. It stops counting when the routine changes.

### Secret

A credential the user stored for one host. The Egress Proxy adds it to matching requests. Agents never see the value. `askEachTime` requires the user's approval for each use: a Secret Window opened for one command, or one `secrets` send. `allowUnattended` lets an unattended routine run open a Secret Window for it (`exec` with `with_secret`). It is not read where a secret is attached without a window: on an agent's own computer the Egress Proxy adds an attached secret to matching requests, in unattended runs too, unless `askEachTime` is on. It is also not read for an unattended task that does not come from a routine, such as a wake set from a chat: that task can open a Secret Window unless `askEachTime` is on.

**Structure:** runtime.user_secret: host, path_prefixes, agent_ids, status

**Lifecycle:** pending → set → revoked. A pending secret can also be revoked. Only a revoked secret can be deleted for good.

### Secret Window

Permission for one agent to use one secret on one computer, opened for one command. It closes when the command ends and lasts at most 10 minutes. While it is open, anything running as that agent on that computer can use the secret, not only that command.

**Structure:** runtime.secret_window

**Lifecycle:** opened → closed | expired.

### Setup

A named set of tools, skills and sub-agent settings that the user applies to an agent, such as Developer or QA.

**Structure:** runtime.user_setup for custom setups

### Shared File

A file in the user's shared store that both the user and the agents can reach. Each change raises its version number. The number is a counter: earlier versions cannot be opened or restored.

**Structure:** computer.shared_file: path, object_key, sha256, version

### Ship Gate

The proof that a commit of a plan is ready to ship: among others, the tasks are done, the approved checks and a review passed on that commit, and no blocking finding is open. Settings can switch some of these off. With `require_gate` on (off by default; turned on for an agent given the Developer setup when native development is enabled), the Policy Guard refuses to open or merge a pull request for the branch through a connector until the gate has passed on its head commit. Pushes are limited too: the agent may push its live plan's own branch before the gate passes, and only the gate commit once the plan is ready to ship. A push to the base branch or to any other ref, and a ref deletion, are refused either way. See [native development](../reference/native-development.md).

**Structure:** runtime.plan_gate

**Lifecycle:** passed | failed | needs_ack. In needs_ack it waits for the user.

### Skill Version

A saved copy of a skill. The user can roll back to an earlier one, which adds a new version.

**Structure:** runtime.skill_version: version, origin (user | agent_proposal | rollback | reset)

### Sub-agent

A short-lived helper that an agent starts for one part of a task. It holds at most the tools its parent gives it and ends with its parent.

**Structure:** runtime.sub_agent

**Lifecycle:** running → completed | failed | timed_out | cancelled.

### Thread State

What is kept about a thread next to its messages: title, goal, summary and archive time. A fork starts a new thread from an earlier message. Compacting summarises older turns.

**Structure:** runtime.thread_state

### Wave

A group of plan tasks that can be done side by side. The next wave starts when this one is verified.

**Structure:** runtime.plan_task.wave

### Work Item

A piece of work that agents hand to each other, with one owner and one state. Agents reach it only through the work_item tool; it has no HTTP route.

**Structure:** runtime.work_item: title, state, owner, assigner, waiting_on, rev, optional pinned ref and pull request. Facts are in runtime.work_item_fact.

**Lifecycle:** open, in_progress, waiting, blocked, done. The owner proposes done by setting waiting on the assigner, and the assigner confirms it. An item without an assigner is closed by its owner.

## Component ids and code

Some component ids on this page come from the canvas and differ from the folder names in the repository.

| Component id | Code |
|---|---|
| `agent-orchestrator` | `services/agent-runtime`, `services/task-scheduler`, `services/agent-registry`, `services/tool-mcp-registry` |
| `policy-engine` | `services/policy-guard` |
| `artifact-store` | Object store; the file list is the table `computer.shared_file` |





<!-- generated:start comp:egress-proxy -->
- **Credential Egress** (`egress-proxy`) - gateway component. Rust card that owns outside-app credentials and is the only route to the internet from Agent VMs, the Code Tool Sandbox and the Connector Runner. Code: services/egress-proxy and services/oauth-broker (two deployments).
<!-- generated:end comp:egress-proxy -->






<!-- generated:start comp:identity-provider -->
- **Platform Infrastructure** (`identity-provider`) - custom component. Cross-cutting, self-hostable infrastructure used by many components: identity, durable workflows and workload identity.
<!-- generated:end comp:identity-provider -->

<!-- generated:start comp:platform-api -->
- **Platform API** (`platform-api`) - backend component. Authenticated read/write API for the web and mobile apps (deployment unit: own TypeScript service). It serves the task board, memory (via the Memory & Context Engine, the only memory writer), agent CRUD and deploys (via Agent Registry), tool, MCP and policy-rule registration (via the Agent & Tool Registry and Policy Guard), approval decisions (forwarded to Policy Guard, which alone writes approvals; high-risk decisions need step-up auth), presigned artifact URLs, and the VM take-over stream proxy. It also serves the user's connections to outside apps (pasted-key connections, listed connectors with OAuth sign-in and a write switch, custom MCP connectors with preview and review by hash, per-tool change review, per-agent connection grants), the brain pages (lessons, groups, modes, thresholds, stats; proxied to the Memory & Context Engine), a thumbs up or down on a finished task (task.feedback), skills (version history and rollback, reach, proposals the user accepts, rejects or widens) and secrets, including deleting a revoked secret's record to free its name. Every query is scoped to the caller's user_id.
<!-- generated:end comp:platform-api -->

<!-- generated:start comp:license-server -->
- **License Server** (`license-server`) - custom component.
<!-- generated:end comp:license-server -->
