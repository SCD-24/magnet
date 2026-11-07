<!-- generated:start cap:data-model-intro -->
# Data Model

Projected from `schema` widgets on the architecture canvas.
<!-- generated:end cap:data-model-intro -->



<!-- generated:start comp:operational-store -->
## Postgres (`operational-store`)

### tool_version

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

### mcp_server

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
| `approval_status` | TEXT | - | - |

### policy_rule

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

### grant

| Field | Type | Flags | Notes |
|---|---|---|---|
| `agent_id` | ULID | NOT NULL | - |
| `tool_id` | TEXT | - | tool_id or mcp_tool |
| `mode` | ENUM(allow, approve, deny) | NOT NULL | - |
| `limits` | JSONB | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |

### policy_decision

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `agent_id` | ULID | NOT NULL | - |
| `task_id` | ULID | NOT NULL | - |
| `action_hash` | BYTEA | NOT NULL | - |
| `outcome` | ENUM(allow, ask, block) | NOT NULL | - |
| `stage` | TEXT | NOT NULL | always_ask \| hard_rule \| user_rule \| mode \| intent_judge |
| `reason` | TEXT | NOT NULL | - |
| `decided_at` | TIMESTAMPTZ | NOT NULL | - |

### event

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

### task

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `owner_agent_id` | ULID | NOT NULL | - |
| `parent_task_id` | ULID | - | - |
| `requested_by` | TEXT | - | user or agent id |
| `goal` | TEXT | - | - |
| `status` | TEXT | - | - |
| `workflow_id` | TEXT | - | Temporal workflow |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `mode` | ENUM(normal, proactive) | NOT NULL | proactive = read-only, enforced by Policy Guard |
| `delegation_depth` | INT | NOT NULL | Loop guard; capped by Policy Guard |

### execution_token

| Field | Type | Flags | Notes |
|---|---|---|---|
| `jti` | ULID | Primary Key | Single-use; replay rejected |
| `user_id` | ULID | NOT NULL | - |
| `agent_id` | ULID | NOT NULL | - |
| `action_hash` | BYTEA | NOT NULL | - |
| `destination` | TEXT | NOT NULL | - |
| `credential_handle` | TEXT | - | e.g. cred:amazon; resolved only by Egress Proxy |
| `expires_at` | TIMESTAMPTZ | NOT NULL | - |
| `used_at` | TIMESTAMPTZ | - | - |

### memory_item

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

### message

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `from_agent_id` | ULID | - | - |
| `to` | TEXT | - | agent or topic |
| `task_id` | ULID | - | - |
| `hop_count` | INT | - | - |
| `body` | JSONB | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS. Written only after a Policy Guard allow |

### agent_request

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `requested_by_agent_id` | ULID | NOT NULL | - |
| `proposed_spec` | JSONB | NOT NULL | - |
| `reason` | TEXT | NOT NULL | - |
| `status` | ENUM(pending, approved, rejected, expired) | NOT NULL | - |
| `created_agent_id` | ULID | - | - |

### agent

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `owner_id` | ULID | NOT NULL | - |
| `handle` | TEXT | UNIQUE | @owner-handle, globally unique |
| `active_definition_version` | INT | - | - |
| `vm_id` | TEXT | - | - |
| `status` | TEXT | - | - |

### approval

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `task_id` | ULID | - | - |
| `agent_id` | ULID | - | - |
| `action` | JSONB | - | Exact action: recipient, amount, diff |
| `status` | TEXT | - | - |
| `expires_at` | TIMESTAMPTZ | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `action_hash` | BYTEA | NOT NULL | Canonical hash of the exact action; execution requires a match |
| `risk_class` | TEXT | NOT NULL | Decides which channels may resolve it and whether step-up auth is needed |
| `decided_by` | TEXT | - | Verified identity + channel; written only by Policy Guard |

### trigger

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

### agent_definition

| Field | Type | Flags | Notes |
|---|---|---|---|
| `agent_id` | ULID | Primary Key (composite) | - |
| `version` | INT | Primary Key (composite) | Immutable |
| `spec` | JSONB | NOT NULL | - |
| `created_at` | TIMESTAMPTZ | - | - |
| `created_by` | TEXT | - | - |

### lease

| Field | Type | Flags | Notes |
|---|---|---|---|
| `resource` | TEXT | Primary Key | e.g. mailbox thread, calendar slot, repo branch |
| `holder_agent_id` | ULID | NOT NULL | - |
| `task_id` | ULID | - | - |
| `expires_at` | TIMESTAMPTZ | - | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |

### oauth_connection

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
| `write_enabled` | BOOLEAN | - | The user signed in with write scopes |
| `created_at` | TIMESTAMPTZ | - | - |

### tool

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | TEXT | Primary Key | - |
| `owner_id` | ULID | - | null = catalogue |
| `kind` | ENUM(builtin, http, code, prompt, mcp) | - | - |
| `version` | INT | - | Immutable |
| `schema` | JSONB | - | - |
| `risk_classes` | JSONB | - | Per action: read, write-reversible, write-irreversible, spend |

### user

| Field | Type | Flags | Notes |
|---|---|---|---|
| `id` | ULID | Primary Key | - |
| `username` | TEXT | UNIQUE, NOT NULL | Prefix of every agent handle (@username-handle) |
| `profile` | JSONB | - | - |
| `default_agent_id` | ULID | - | Receives unaddressed messages (usually the coordinator) |
| `plan` | TEXT | - | - |

### checkpoint

| Field | Type | Flags | Notes |
|---|---|---|---|
| `task_id` | ULID | Primary Key (composite) | - |
| `seq` | INT | Primary Key (composite) | - |
| `user_id` | ULID | NOT NULL | Tenant; RLS |
| `state` | JSONB | NOT NULL | - |
| `created_at` | TIMESTAMPTZ | NOT NULL | - |
<!-- generated:end comp:operational-store -->

