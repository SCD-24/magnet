<!-- generated:start cap:data-model-intro -->
# Data Model

Projected from `schema` widgets on the architecture canvas.
<!-- generated:end cap:data-model-intro -->

The migrations in [`db/migrations`](../../db/migrations) are the source of truth. If this page and a migration disagree, the migration is right.

Every table is named `schema.table`. The first part lists columns for the core tables. [Other tables](#other-tables) gives one line for each remaining table, and [Roles and row-level security](#roles-and-row-level-security) says who may write what.



<!-- generated:start comp:operational-store -->
## Postgres (`operational-store`)

### tools.tool_version

| Field | Type | Flags | Notes |
|---|---|---|---|
| `tool_id` | TEXT | Primary Key (composite) | - |
| `version` | INT | Primary Key (composite) | Immutable |
| `user_id` | ULID | - | null = catalogue; RLS otherwise |
| `schema` | JSONB | NOT NULL | Pinned; MCP schema change pauses the tool until the user approves it |
| `risk_classes` | JSONB | NOT NULL | Per action; platform may raise, never lower |
| `lint_status` | TEXT | NOT NULL | Injection lint of descriptions |
| `redteam_status` | TEXT | NOT NULL | not_required (no red-team gate runs) |
| `status` | TEXT | NOT NULL | approved \| pending_approval \| revoked \| paused |
| `description` | TEXT | - | - |
| `created_at` | TIMESTAMPTZ | - | - |

### tools.mcp_server

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | TEXT | Primary Key | - |
| `owner_id` | ULID | NOT NULL | - |
| `url` | TEXT | NOT NULL | - |
| `auth_method` | TEXT | - | - |
| `pinned_tools` | JSONB | - | - |
| `status` | TEXT | - | - |
| `prefix` | TEXT | - | Tool-name prefix for this server |
| `credential_handle` | TEXT | - | - |
| `name` | TEXT | - | - |
| `listed_id` | TEXT | - | Set for a listed connector (shipped data) |
| `listed_revision` | TEXT | - | Revision of the shipped data last pinned |
| `last_refreshed_at` | TIMESTAMPTZ | - | - |
| `schema_hash` | TEXT | - | Hash of the tool set the user reviewed |
| `approval_status` | ENUM(approved, pending_reapproval) | NOT NULL | - |
| `pinned_at` | TIMESTAMPTZ | - | - |

### policy.policy_rule

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `scope` | ENUM(user, agent, tool) | NOT NULL | - |
| `scope_ref` | TEXT | - | agent_id or tool id when scoped |
| `conditions` | JSONB | NOT NULL | Compiled to Cedar |
| `mode` | ENUM(allow, ask, deny) | NOT NULL | Resolution: deny > ask > allow |
| `always_ask` | BOOLEAN | NOT NULL | Cannot be overridden by any allow rule |
| `expires_at` | TIMESTAMPTZ | - | - |
| `created_from_approval_id` | ULID | - | Standing rule converted from an approval |

### policy.grant

| Field | Type | Flags | Notes |
|---|---|---|---|
| `agent_id` | ULID | NOT NULL | - |
| `tool_id` | TEXT | - | tool_id or mcp_tool |
| `mode` | ENUM(allow, approve, deny) | NOT NULL | - |
| `limits` | JSONB | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `actions` | TEXT[] | - | Tool actions the grant covers |

### policy.policy_decision

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `agent_id` | ULID | NOT NULL | - |
| `task_id` | ULID | NOT NULL | - |
| `action_hash` | BYTEA | NOT NULL | - |
| `outcome` | ENUM(allow, ask, block) | NOT NULL | - |
| `stage` | TEXT | NOT NULL | always_ask \| hard_rules \| user_rules \| mode \| judge \| taint \| grant \| destination_gate \| pr_approval \| approval \| dependency \| kind \| agent \| task \| definition_version |
| `reason` | TEXT | NOT NULL | - |
| `decided_at` | TIMESTAMPTZ | NOT NULL | - |
| `request_id` | ULID | - | - |
| `sub_agent_id` | ULID | - | - |
| `tool_ref` | TEXT | - | - |
| `superseded_at` | TIMESTAMPTZ | - | - |

### event_log.event

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `agent_id` | ULID | - | Per-agent audit stream |
| `task_id` | ULID | - | - |
| `type` | TEXT | NOT NULL | plan, model I/O, tool call, tool outcome, policy decision, approval, task feedback, inter-agent message |
| `payload` | JSONB | - | - |
| `occurred_at` | TIMESTAMPTZ | NOT NULL | Append-only; no updates or deletes |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `source` | TEXT | NOT NULL | channel, webhook source, scheduler, agent, guard |
| `trust` | ENUM(user, system, untrusted) | NOT NULL | Only trust=user events may instruct an agent |

### runtime.task

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `owner_agent_id` | ULID | NOT NULL | - |
| `parent_task_id` | ULID | - | - |
| `requested_by` | TEXT | - | user or agent id |
| `goal` | TEXT | - | - |
| `status` | TEXT | - | queued \| running \| awaiting_approval \| awaiting_control \| awaiting_delegations \| done \| failed \| cancelled; no CHECK constraint |
| `workflow_id` | TEXT | - | Temporal workflow |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `mode` | ENUM(normal, proactive) | NOT NULL | proactive = read-only, enforced by Policy Guard |
| `delegation_depth` | INT | NOT NULL | Loop guard; capped by Policy Guard |
| `definition_version` | INT | - | Agent definition version the task runs on |
| `source_event_id` | ULID | - | - |
| `correlation_id` | ULID | - | - |
| `hop` | INT | NOT NULL | - |
| `routine_id` | ULID | - | Set for a run of a routine |
| `origin_routine_id` | ULID | - | - |
| `run_id` | ULID | - | - |
| `unattended` | BOOLEAN | NOT NULL | - |
| `inherited_taint` | TEXT[] | NOT NULL | - |
| `goal_author` | TEXT | - | - |
| `work_item_id` | ULID | - | - |
| `work_item_rev` | INT | - | - |
| `wrap_up_requested_at` | TIMESTAMPTZ | - | - |

### policy.execution_token

| Field | Type | Flags | Notes |
|---|---|---|---|
| `jti` | ULID | Primary Key | Single-use; replay rejected |
| `user_id` | ULID | NOT NULL | - |
| `agent_id` | ULID | NOT NULL | - |
| `action_hash` | BYTEA | NOT NULL | - |
| `destination` | TEXT | NOT NULL | - |
| `credential_handle` | TEXT | - | e.g. cred:amazon; resolved only by Egress Proxy |
| `expires_at` | TIMESTAMPTZ | NOT NULL | - |
| `used_at` | TIMESTAMPTZ | - | Not written by any service; the Egress Proxy counts uses in memory |
| `kid` | TEXT | - | Signing key id |
| `max_uses` | INT | NOT NULL | Policy Guard always writes 1 |

### memory.memory_item

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `scope` | ENUM(private, team, profile) | NOT NULL | - |
| `agent_id` | ULID | - | Writing agent |
| `source` | TEXT | - | Origin of the content |
| `trust` | ENUM(trusted, untrusted) | NOT NULL | Untrusted items never become standing rules without user confirmation |
| `embedding` | VECTOR | - | - |
| `content` | TEXT | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `kind` | ENUM(profile, preference, fact, goal, experience, project) | NOT NULL | - |
| `confidence` | REAL | NOT NULL | - |
| `updated_at` | TIMESTAMPTZ | NOT NULL | - |
| `version` | INT | NOT NULL | - |
| `created_at` | TIMESTAMPTZ | NOT NULL | - |

### runtime.message

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `from_agent_id` | ULID | - | - |
| `to` | TEXT | - | agent or topic |
| `task_id` | ULID | - | - |
| `hop_count` | INT | - | - |
| `body` | JSONB | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS. Written only after a Policy Guard allow |

### registry.agent_request

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `requested_by_agent_id` | ULID | NOT NULL | - |
| `proposed_spec` | JSONB | NOT NULL | - |
| `reason` | TEXT | NOT NULL | - |
| `status` | ENUM(pending, approved, rejected, expired) | NOT NULL | - |
| `created_agent_id` | ULID | - | - |

### registry.agent

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `owner_id` | ULID | NOT NULL | - |
| `handle` | TEXT | UNIQUE | @owner-handle, globally unique |
| `active_definition_version` | INT | - | - |
| `vm_id` | TEXT | - | - |
| `status` | ENUM(active, paused, archived) | - | - |
| `archived_at` | TIMESTAMPTZ | - | Set while the agent is archived |

### policy.approval

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `task_id` | ULID | - | - |
| `agent_id` | ULID | - | - |
| `action` | JSONB | - | Exact action: recipient, amount, diff |
| `status` | ENUM(pending, approved, denied, expired, consumed) | NOT NULL | consumed once Policy Guard has allowed the approved action |
| `expires_at` | TIMESTAMPTZ | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `action_hash` | BYTEA | NOT NULL | Canonical hash of the exact action; execution requires a match |
| `risk_class` | TEXT | NOT NULL | Decides which channels may resolve it and whether step-up auth is needed |
| `decided_by` | TEXT | - | Verified identity + channel; written only by Policy Guard |
| `request_id` | ULID | - | - |
| `sub_agent_id` | ULID | - | - |
| `origin` | JSONB | - | - |
| `decided_at` | TIMESTAMPTZ | - | - |
| `signalled_at` | TIMESTAMPTZ | - | - |
| `consumed_at` | TIMESTAMPTZ | - | Set together with status consumed |
| `channel_code` | TEXT | - | - |
| `convertible` | BOOLEAN | - | - |
| `not_convertible_reason` | TEXT | - | - |
| `destination_gate` | BOOLEAN | NOT NULL | - |
| `pr_stage` | ENUM(open_pr, merge_pr) | - | - |
| `pr_ask_once` | BOOLEAN | NOT NULL | - |
| `pr_gate_commit` | TEXT | - | - |

### scheduling.trigger

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `agent_id` | ULID | NOT NULL | - |
| `definition_version` | INT | NOT NULL | Derived from the pinned definition on deploy |
| `kind` | ENUM(schedule, event, proactive) | NOT NULL | - |
| `spec` | JSONB | NOT NULL | CRON_TZ expression or event filter |
| `goal` | TEXT | - | - |
| `next_fire_at` | TIMESTAMPTZ | - | - |
| `routine_id` | ULID | - | Set for the trigger of a routine |
| `goal_author` | TEXT | - | - |

### registry.agent_definition

| Field | Type | Flags | Notes |
|---|---|---|---|
| `agent_id` | ULID | Primary Key (composite) | - |
| `version` | INT | Primary Key (composite) | Immutable |
| `spec` | JSONB | NOT NULL | - |
| `created_at` | TIMESTAMPTZ | - | - |
| `created_by` | TEXT | - | - |
| `risky` | BOOLEAN | NOT NULL | - |

### runtime.lease

| Field | Type | Flags | Notes |
|---|---|---|---|
| `resource` | TEXT | Primary Key | e.g. mailbox thread, calendar slot, repo branch |
| `holder_agent_id` | ULID | NOT NULL | - |
| `task_id` | ULID | - | - |
| `expires_at` | TIMESTAMPTZ | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |

### tools.oauth_connection

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `provider` | TEXT | NOT NULL | - |
| `scopes` | TEXT[] | NOT NULL | Narrowest the user picked |
| `vault_ref` | TEXT | NOT NULL | Refresh token lives in Vault only; empty for flows that keep it under oauth/conn.<id> |
| `status` | ENUM(active, revoked, needs_reconnect) | NOT NULL | needs_reconnect when the provider refuses the refresh token; revoked is final |
| `name` | TEXT | - | - |
| `auth_kind` | TEXT | - | Pasted key or OAuth |
| `host` | TEXT | - | - |
| `mcp_server_id` | TEXT | - | - |
| `write_enabled` | BOOLEAN | NOT NULL | The user signed in with write scopes |
| `created_at` | TIMESTAMPTZ | NOT NULL | - |

### tools.tool

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | TEXT | Primary Key | - |
| `owner_id` | ULID | - | null = catalogue |
| `kind` | ENUM(builtin, http, code, prompt, mcp) | - | - |
| `version` | INT | - | Immutable |
| `schema` | JSONB | - | - |
| `risk_classes` | JSONB | - | Per action: read, write-reversible, write-irreversible, spend |
| `name` | TEXT | - | - |
| `mcp_server_id` | TEXT | - | - |
| `oauth_connection_id` | ULID | - | - |

### registry.user

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `username` | TEXT | UNIQUE, NOT NULL | Prefix of every agent handle (@username-handle) |
| `profile` | JSONB | - | - |
| `default_agent_id` | ULID | - | Receives unaddressed messages (usually the coordinator) |
| `plan` | TEXT | - | - |
| `oidc_issuer` | TEXT | - | - |
| `oidc_subject` | TEXT | - | - |
| `last_seen_at` | TIMESTAMPTZ | - | - |

### runtime.checkpoint

| Field | Type | Flags | Notes |
|---|---|---|---|
| `task_id` | ULID | Primary Key (composite) | - |
| `seq` | INT | Primary Key (composite) | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `state` | JSONB | NOT NULL | - |
| `created_at` | TIMESTAMPTZ | NOT NULL | - |
<!-- generated:end comp:operational-store -->

## Other tables

### Schema `brain`

What agents learned from failed tool calls. See Lesson and Brain Mode in the [glossary](../domain/glossary.md).

| Table | What it holds |
|---|---|
| `brain.lesson` | A learned fix. `kind`: `fix`, `order`, `substitute`, `dead_end`, `cheaper`. `state`: `candidate`, `active`, `strong`, `archived`. A deleted lesson keeps its row with `deleted_at` set. |
| `brain.lesson_evidence` | The task outcomes that support or weaken a lesson. |
| `brain.lesson_link` | Groups lessons that share a fix and an error class, with the programs it leaves out. Used for analogies. |
| `brain.served` | Each lesson picked for a call. `stage`: `after_error`, `before_call`. `mode`: `shadow`, `on`. |
| `brain.setting` | Brain mode (`off`, `shadow`, `on`) for the user or one agent. |
| `brain.threshold` | Tuned values with `floor`, `ceiling` and `locked`. |
| `brain.threshold_change` | History of threshold changes. `kind`: `tuned`, `locked`, `unlocked`. |
| `brain.paused_group` | Tools or programs the user paused learning for. |
| `brain.base_rate` | Success counts and typical duration per tool, program, subcommand or call shape. |
| `brain.job_state` | Progress of the learning job: last event read, learn-from time, last tuning. |

### Schema `computer`

Agent computers, the shared file store and the live view.

| Table | What it holds |
|---|---|
| `computer.vm` | One computer. `kind`: `shared`, `isolated`. `state`: `starting`, `running`, `paused`, `hibernated`, `archived`, `failed`. |
| `computer.agent_settings` | Per-agent computer settings: isolated or shared, root, vCPUs, memory, workspace size. |
| `computer.desktop` | The desktop display of an agent on a VM. `state`: `active`, `idle`, `closed`. |
| `computer.control_lock` | Who holds the input. `state`: `agent`, `handoff_pending`, `user`, `requested`. |
| `computer.control_grant` | How long the user's control of an agent's desktop may still be renewed. |
| `computer.view_session` | Open live-view sessions and which one holds the input. |
| `computer.view_ticket_redemption` | Nonces of used live-view tickets, so a ticket works once. |
| `computer.action_execution` | Result of a computer action per policy decision, so a retry does not run it twice. |
| `computer.agent_wake` | A pending or fired wake. `kind`: `timer`, `program`. `fired_reason`: `condition`, `timeout`, `vm_restarted`, `cancelled`. |
| `computer.vm_program` | Background programs an agent started, with their restart count. |
| `computer.vm_program_owner` | Which agents have programs on a VM. Keeps the VM awake. |
| `computer.program_keep_awake` | When to ask next whether a program still needs the VM awake. |
| `computer.approved_package` | Packages the user approved, offered again after a system disk reset. `source`: `apt`, `deb`. |
| `computer.package_offer` | An offer to reinstall approved packages. `status`: `pending`, `installing`, `done`. |
| `computer.user_package_settings` | Whether approved packages are reinstalled without asking. |
| `computer.shared_file` | Path, size, hash and version of a shared file. The bytes are in the object store under `object_key`. |
| `computer.shared_file_tombstone` | Deleted shared paths, so that sync can remove them on a VM. |
| `computer.shared_object_release` | Object keys that no file uses any more and when they may be deleted. |
| `computer.scratch_clear_pending` | Task scratch folders waiting to be cleared. |

### Schema `history`

Conversation history.

| Table | What it holds |
|---|---|
| `history.interaction_turn` | One turn of a conversation. `role`: `user`, `agent`. Carries its `taint`. |

### Schema `memory`

Memory and retrieval.

| Table | What it holds |
|---|---|
| `memory.retrieval_setting` | The user's embedding choice (`default`, `off`, `custom`) with provider and model. |
| `memory.index_chunk` | One searchable piece of text, with an optional embedding. `source`: `memory`, `turn`, `skill`, `file`. `scope`: `private`, `team`, `profile`, `thread`, `all_agents`, `agent_folder`, `shared`, `upload`. |
| `memory.index_queue` | Sources waiting to be indexed, with attempts and the last error. |
| `memory.index_state` | Per user: when indexing was switched on, the backfill and the embedding model in use. |
| `memory.agent_pin` | A document pinned to an agent, stored whole. Untrusted until the user marks it `trusted`. |

### Schema `policy`

Policy Guard settings and records next to the core tables above.

| Table | What it holds |
|---|---|
| `policy.destination_allow` | Hosts the user allowed, for all agents or one. |
| `policy.destination_bundle` | Named groups of hosts. |
| `policy.run_grant` | Hosts allowed for one run only, with an expiry. |
| `policy.user_skip_all` | The user's skip-all switch. |
| `policy.agent_gate_override` | Per-agent destination gate override and skip-all. |
| `policy.pr_approval_setting` | Pull-request approval. `open_pr`: `ask`, `auto`. A merge can only be `ask`. |
| `policy.pr_block_notice` | Why opening or merging a pull request was blocked. |
| `policy.observed_push` | Git pushes the gate allowed: repository, ref, old and new commit. |
| `policy.room_chain_approval` | Links an approval to a room and a chain of agent messages, with an expiry. |

### Schema `registry`

Accounts, agents and channels.

| Table | What it holds |
|---|---|
| `registry.account_status` | Sign-up state of an account. `status`: `pending`, `approved`, `rejected`, `suspended`. |
| `registry.first_admin_claim` | One row: the first-admin claim, which can be taken once. |
| `registry.erasure_request` | Account erasure request. `state`: `pending`, `cancelled`, `running`, `done`. `grace_until` is at least 14 days after the request. |
| `registry.handle` | Agent handles. `state`: `active`, `reserved`. |
| `registry.deployment` | Each deploy or rollback of an agent definition. |
| `registry.definition_eval` | Recorded evaluation result of a definition version. |
| `registry.agent_notification_prefs` | Quiet hours and batching per agent. |
| `registry.channel_identity` | A linked sender. `kind`: `slack`, `teams`, `email`, `sms`. |
| `registry.channel_link_code` | Hashed one-time codes that link a sender to a user. |
| `registry.channel_thread` | Maps a channel conversation to a magnet thread. |

### Schema `runtime`

Tasks, rooms, plans, skills, secrets and settings.

| Table | What it holds |
|---|---|
| `runtime.decision_record` | A recorded decision in a thread. `source`: `agent`, `user`. Carries its `taint`. |
| `runtime.work_item` | Work handed between agents. `state`: `open`, `in_progress`, `waiting`, `blocked`, `done`. Has an owner, an assigner, an agent it waits on, a `rev`, and an optional pinned ref and pull request. |
| `runtime.work_item_access` | Agents that may see an item. `via`: `handoff`, `channel`, `waiting_on`. |
| `runtime.work_item_fact` | Claims about an item. `source`: `self`, `runtime`, `relayed`. |
| `runtime.room` | A group room with an optional lead agent. `archived_at` is set while archived. |
| `runtime.room_member` | Agents in a room. `wake`: `mention`, `all`. |
| `runtime.room_wake_replayed` | Held wakes already replayed after a room pause. |
| `runtime.thread_state` | Title, goal, summary, archive time and fork parent of a thread. |
| `runtime.agent_message` | Messages between agents. `kind`: `message`, `delegation`, `delegation_result`. |
| `runtime.sub_agent` | A sub-agent of a task. `status`: `running`, `completed`, `failed`, `timed_out`, `cancelled`. |
| `runtime.sub_agent_desktop_hold` | Which sub-agent of a task holds the desktop. |
| `runtime.subscription_cursor` | Last event each event subscriber handled. |
| `runtime.agent_bootstrap` | Marks that the first-agent setup ran for a user. |
| `runtime.plan` | A development plan. `status`: `open`, `paused`, `needs_user`, `ready_to_ship`, `shipped`, `abandoned`. |
| `runtime.plan_task` | A task of a plan, in a wave. `status`: `open`, `started`, `blocked`, `done`. |
| `runtime.plan_attempt` | Failed attempts at a plan task. `cause`: `verify_failed`, `blocked`, `other`. |
| `runtime.plan_check` | A check result on a commit. `source`: `self` (reported by the agent), `runtime` (run by magnet). |
| `runtime.plan_review` | An independent review. `status`: `requested`, `running`, `recorded`, `failed`. `verdict`: `pass`, `changes_requested`. |
| `runtime.plan_finding` | A review finding. `severity`: `blocking`, `major`, `minor`. `status`: `open`, `resolved`, `fix_task`. |
| `runtime.plan_gate` | The ship gate of a plan on a commit. `state`: `passed`, `failed`, `needs_ack`. |
| `runtime.plan_link` | Runtime tasks that belong to a plan. `role`: `lead`, `sub`, `reviewer`, `continuation`. |
| `runtime.plan_note` | Notes and decisions written on a plan. |
| `runtime.repo_check` | Commands the user approved for a repository. `tier`: `setup`, `fast`, `slow`. |
| `runtime.repo_check_proposal` | Proposed or changed commands. `state`: `pending`, `rejected`. |
| `runtime.repo_map` | The stored map of a repository, per agent. |
| `runtime.repo_standard` | The coding standards document of a repository and what the user approved of it. |
| `runtime.verify_run` | A run of the approved checks. `state`: `requested`, `running`, `passed`, `failed`, `lost`. |
| `runtime.verify_result` | Result of one check in a run, for attempt 1 or 2. |
| `runtime.verify_test` | Single test outcomes in a run. `outcome`: `passed`, `failed`, `skipped`. |
| `runtime.dev_setting` | Development settings. `scope`: `user`, `agent`, `repo`. See [native development](native-development.md). |
| `runtime.user_secret` | Name, host and routing of a secret, never its value. `status`: `pending`, `set`, `revoked`. `ask_each_time` and `allow_unattended` limit its use. |
| `runtime.secret_window` | One permission to use a secret, opened for one exec; while it is open, any process of that agent on that computer can use the secret. Ids and times only. |
| `runtime.secret_exec_end` | Marks that an exec has ended. Ids and time only. |
| `runtime.user_secret_host_generation` | Write counter per user and host. The model gateway orders the writes of a host by it. |
| `runtime.user_secret_host_resync` | Hosts whose secret routes are queued to be written again. |
| `runtime.user_skills` | Custom skills and changed built-in skills. `scope_agent_id` limits a skill to one agent. |
| `runtime.skill_version` | Saved versions of a skill. `origin`: `user`, `agent_proposal`, `rollback`, `reset`. |
| `runtime.skill_proposal` | A skill an agent proposed. `status`: `pending`, `accepted`, `rejected`. |
| `runtime.skill_setting` | Whether a skill is on for an agent. `source`: `user`, `setup`. |
| `runtime.user_setup` | Custom setups: a named set of tools, skills and sub-agent settings. |
| `runtime.user_agent_templates` | Custom agent templates and changed built-in ones. |
| `runtime.user_model_routing` | Model tiers and the decider for sub-agents. |
| `runtime.user_preferences` | Theme: `auto`, `light`, `dark`. |
| `runtime.user_system_guidance` | The user's own text for a system guidance section. |
| `runtime.user_tool_defaults` | Whether a tool is given to new agents. |
| `runtime.agent_budget` | Daily and monthly spend limit of an agent. |
| `runtime.agent_budget_default` | The user's default spend limit. |
| `runtime.feedback_report` | Feedback sent from the app. `kind`: `bug`, `idea`, `other`. |
| `runtime.instance` | One row: the id of this installation. |
| `runtime.instance_license` | One row: the license key. |
| `runtime.instance_lease` | One row: the license lease. `status`: `none`, `active`, `revoked`, `invalid`. |
| `runtime.usage_report_log` | Each daily usage report and its outcome. |

### Schema `scheduling`

Routines next to the `scheduling.trigger` table above.

| Table | What it holds |
|---|---|
| `scheduling.routine` | A scheduled or event routine. `kind`: `schedule`, `event`. `delivery`: `chat`, `room`, `runs`. |
| `scheduling.routine_grant` | What an unattended run of a routine may do: commands, hosts and limits, bound to a `spec_hash`, with an expiry. Enforced only with `ROUTINE_GRANT_MODE=enforce`, and then only its commands, expiry and time limit; the shipped default, `shadow`, only logs. |
| `scheduling.routine_action` | Stored result of a routine change an agent made, so a retry returns the same answer. |
| `scheduling.suspended_skip` | Trigger events skipped because the account was suspended. |

## Roles and row-level security

[`packages/db/schema-ownership.yaml`](../../packages/db/schema-ownership.yaml) lists the owner of each schema, the roles that may write each table and the roles each service login may assume. The grants are made in the migrations.

- **Tenant isolation.** Row-level security is enabled and forced on every table except the six below, so it also binds the table owner. The `tenant_isolation` policy compares the owner of a row (`user_id`, `owner_id`, `id` in `registry.user`, or the owner of its agent) with the setting `app.user_id`, which `withUserContext` sets for the transaction. Rows of `tools.tool` and `tools.tool_version` without an owner are built-in and visible to every user. `registry.account_status` and `registry.first_admin_claim` have policies of their own instead.
- **Access across tenants.** Some tables have further policies that let one role reach rows of every user. PostgreSQL combines them with `tenant_isolation` by OR. Table grants still apply, and so do restrictive policies, which PostgreSQL combines by AND and which narrow what a role may read or write.
  - Any role with a grant on `registry.handle` (`registry_service`) reads every handle and can delete expired reservations.
  - `scheduler_service` reads all triggers and routines, and every event that is not `policy.*` and not on the exclusion list of the `scheduler_subscriber_read` policy. A new event type is readable until it is added to that list.
  - `runtime_service` reads selected event types.
  - `event_log_thread_lookup` reads every event, for thread lookups.
  - The owner roles `computer_owner`, `memory_owner`, `policy_owner`, `registry_owner`, `runtime_owner` and `tools_owner` read all rows of some tables, for sweeps and lookups. `registry_owner` can also write every row of `registry.user`, `registry.channel_identity`, `registry.account_status` and `registry.first_admin_claim`, update running erasure requests past their grace time and insert account decision events; `memory_owner` can also write every row of `memory.index_chunk`, `memory.index_queue`, `memory.index_state` and `memory.retrieval_setting`.
- **Without row-level security.** `registry.channel_link_code`, `runtime.subscription_cursor`, `runtime.instance`, `runtime.instance_license`, `runtime.instance_lease` and `runtime.usage_report_log`.
- **No role in the migrations can log in or bypass row-level security.** Each service has its own login, made at deployment, that is a member of the roles below. Agent Worker, Platform API and Memory Engine switch to a role with `SET LOCAL ROLE` where they need it.
- **Owners.** Each schema belongs to `<schema>_owner`, except `brain`, which belongs to `memory_owner`, and `usage`, which holds only a function and belongs to the role that runs the migrations.

A role with "functions only" has no direct write on a table. It calls `SECURITY DEFINER` functions, which check the caller.

| Service login | Role | Writes |
|---|---|---|
| `magnet_agent_registry` | `registry_service` | Most of `registry`, plus `policy.grant` and `policy.policy_rule` |
| `magnet_tool_registry` | `tool_registry_service` | All of `tools` |
| `magnet_policy_guard` | `policy_owner` | All of `policy`, `runtime.secret_window` (insert, and set `closed_at`), `runtime.secret_exec_end` (insert only); the login itself also inserts into `event_log.event` |
| `magnet_runtime` | `runtime_service` | `runtime.task`, `runtime.agent_message`, `runtime.sub_agent`, `runtime.thread_state` and related tables, `event_log.event` |
| `magnet_task_scheduler` | `scheduler_service` | `scheduling.trigger`, `scheduling.suspended_skip`, `runtime.task`, `runtime.subscription_cursor`, `event_log.event` |
| `magnet_computer_runtime` | `computer_service` | Most of `computer`, `event_log.event` |
| `magnet_event_ingestion` | `event_ingestion_writer` | `event_log.event` |
| `magnet_memory_engine` | `memory_engine_writer` | All of `memory` |
| `magnet_memory_engine` | `memory_engine_reader` | Nothing (read only) |
| `magnet_memory_engine` | `brain_writer` | All of `brain`, `event_log.event` |
| `magnet_agent_worker` | `agent_worker_writer` | `event_log.event`, `history.interaction_turn` |
| `magnet_agent_worker` | `agent_worker_decision` | `runtime.decision_record` |
| `magnet_agent_worker` | `agent_worker_secrets` | `runtime.user_secret` |
| `magnet_agent_worker` | `agent_worker_plan`, `agent_worker_work_item` | Functions only |
| `magnet_agent_worker` | `agent_worker_rooms`, `agent_worker_routines`, `agent_worker_skills` | No direct table write |
| `magnet_platform_api` | `platform_api_reader` | Nothing (read only) |
| `magnet_platform_api` | `platform_api_agent_templates` | `runtime.user_agent_templates` |
| `magnet_platform_api` | `platform_api_bootstrap` | `runtime.agent_bootstrap` |
| `magnet_platform_api` | `platform_api_budgets` | `runtime.agent_budget`, `runtime.agent_budget_default` |
| `magnet_platform_api` | `platform_api_computer` | `computer.control_grant`, `computer.view_session`, `computer.view_ticket_redemption` |
| `magnet_platform_api` | `platform_api_erasure` | `registry.erasure_request`, `event_log.event` |
| `magnet_platform_api` | `platform_api_feedback` | `runtime.feedback_report` |
| `magnet_platform_api` | `platform_api_files` | `computer.shared_file`, `computer.shared_file_tombstone`, `computer.shared_object_release`, `event_log.event` |
| `magnet_platform_api` | `platform_api_guidance` | `runtime.user_system_guidance` |
| `magnet_platform_api` | `platform_api_license` | `runtime.instance_license`, `runtime.instance_lease` |
| `magnet_platform_api` | `platform_api_model_routing` | `runtime.user_model_routing` |
| `magnet_platform_api` | `platform_api_plans` | Functions only |
| `magnet_platform_api` | `platform_api_preferences` | `runtime.user_preferences` |
| `magnet_platform_api` | `platform_api_room_events` | `event_log.event` |
| `magnet_platform_api` | `platform_api_rooms` | `runtime.room`, `runtime.room_member` |
| `magnet_platform_api` | `platform_api_routines` | `scheduling.routine`, `scheduling.routine_action`, `scheduling.routine_grant` |
| `magnet_platform_api` | `platform_api_secrets` | `runtime.user_secret`, `runtime.user_secret_host_generation`, `runtime.user_secret_host_resync` |
| `magnet_platform_api` | `platform_api_setups` | `runtime.user_setup` |
| `magnet_platform_api` | `platform_api_skills` | `runtime.user_skills`, `runtime.skill_version`, `runtime.skill_proposal`, `runtime.skill_setting` |
| `magnet_platform_api` | `platform_api_threads` | `runtime.thread_state` |
| `magnet_platform_api` | `platform_api_tool_defaults` | `runtime.user_tool_defaults` |
| `magnet_platform_api` | `platform_api_usage_report` | `runtime.usage_report_log` |
