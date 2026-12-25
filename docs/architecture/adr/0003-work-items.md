# 0003: Work items

Status: Proposed; built through WP6, including WP5b. WP6b and the board UI are not built. This record changes no code, schema or configuration by itself; WP1 (migration `0260_work_item_store.sql`) builds the "Columns and constraints" below. Slice 1 is the build order WP1 to WP7 below. The findings in "Findings from WP0" were read at origin/main `c82e15a60a254a98b344f9e9448ee5b83e00550f`; a claim marked UNVERIFIED could not be confirmed there. The two additions on the notice route and the web rendering (finding 1) were read at `508281d07b6da20ce4fe23be2dd4dedb04cc9993`.

## Context

Agents hand work to each other today by prose. The problems this record answers:

- **Retold prose.** A task is described again in every message that mentions it, and each retelling drifts from the one before.
- **Every mention is a full task.** `send_agent_message`, a room @mention and a delegation each start a recipient task that reads a whole prompt (`wakeAgent`, `services/agent-runtime/src/agent-wake.ts:227-251`). There is no way to say "the state of this piece of work changed" without that cost.
- **State is spread over files and chat.** What is open, who waits on whom and what was decided lives in plan notes, in room transcripts and in agents' own files. No single row says what state a piece of work is in.
- **Relayed claims.** An agent repeats what another agent said as if it had checked it. Nothing records who said a fact first or whether the claimant saw it itself.
- **The stale-approval miss.** A merge went ahead while an approval matched a different commit than the pull request head (PR #1147; see the finding below). Nothing tied the approval to a commit sha, and nothing in the hand-off carried the commit the claim was about.

## Decision

Slice 1 adds work items as a first-class, tenant-isolated record that agents read and change through one worker-executed tool, and a transition wake that tells the other party the state moved.

### Data

- **Own tables, no plan link.** `runtime.work_item`, `runtime.work_item_access` and `runtime.work_item_fact`, all in schema `runtime`, all tenant-isolated, every child row carrying `user_id`. They do not reference the plan tables. A plan link is deferred.
- **Plan-store patterns** (`db/migrations/0177_plan_store.sql` header, lines 1-12; `services/agent-worker/src/plan/executor.ts:1-6`):
  - A new role `agent_worker_work_item` holds no table privilege, now or later. It only executes the functions.
  - Every read and write is a `SECURITY DEFINER` function owned by `runtime_owner`.
  - The caller is derived in SQL from the task id (the task's owner agent and user). The worker passes the task id, the arguments and the taint flag, never an agent id or a user id.
- **States:** `open`, `in_progress`, `waiting`, `blocked`, `done`.
- **Pinned ref (optional):** `(ref_kind, ref_value)`, checked by a function `work_ref_ok(ref_kind, ref_value)`. `git_commit` is the first kind (a full lowercase hex object id). New kinds add a branch to that one function. The ref is recorded, not resolved: slice 1 does not ask GitHub anything.
- **Facts** (`work_item_fact`) have a source of `self`, `runtime` or `relayed`. A `relayed` fact carries `relayed_from_agent_id`. `self` is what the writing agent says it did or saw; `runtime` is written only by the runtime (budget stops, held wakes, origin); `relayed` is what another agent said. A reader can tell the three apart without reading prose.
- **Visibility:** the owner, the assigner and the agents the item was handed to, through `work_item_access`. Nobody else, in the same tenant or another. A function returns "not found" for an item the caller may not see, never "forbidden".
- **Done:** the owner never sets `done`. The owner proposes done by moving the item to `waiting` on the assigner, and the assigner confirms by moving it to `done`.
- **Origin:** the item stores `origin_thread_id` and `origin_room_id` (see "Origin and the thread" below).

#### Columns and constraints (built in WP1, migration `0260_work_item_store.sql`)

All three tables are owned by `runtime_owner`, carry `user_id` (`ulid`, NOT NULL), and have row-level security enabled and forced with the `tenant_isolation` policy of `0177_plan_store.sql:209-215`. No role is granted any table privilege.

- **`runtime.work_item`**
  - Columns: `id` (ulid, primary key); `title` (text, NOT NULL, 1 to 200 characters, none of CR, LF, VT, FF, U+0085, U+2028 or U+2029); `state` (text, NOT NULL, default `open`, one of the five states above); `owner_agent_id` (NOT NULL); `assigner_agent_id`, `waiting_on_agent_id` (NULL); `ref_kind`, `ref_value`, `ref_source` (text, NULL), `ref_set_by_agent_id`, `ref_set_at`; `origin_thread_id`, `origin_room_id` (NULL); `tainted` (boolean, NOT NULL, default false); `rev` (integer, NOT NULL, default 1); `done_by_agent_id`, `done_at`; `created_at`, `updated_at` (default `now()`). No plan link column.
  - CHECKs: `waiting_on_agent_id` is set only in `waiting` or `blocked` and never equals the owner; `assigner_agent_id` never equals the owner; `ref_kind`, `ref_value` and `ref_source` are all NULL or all set; a set ref passes `runtime.work_ref_ok`; `ref_source` is `self` or `runtime`; `rev >= 1`; `(state = 'done') = (done_at IS NOT NULL)`. `UNIQUE (id, user_id)` is the target of the composite foreign keys of the two child tables.
  - Indexes: `(user_id, owner_agent_id, state)` where `state <> 'done'`; `(user_id, waiting_on_agent_id)` where it is not NULL; `(user_id, updated_at DESC)`.
- **`runtime.work_item_access`**: one row per agent per item (primary key `(item_id, agent_id)`). `(item_id, user_id)` references `work_item (id, user_id)` with `ON DELETE CASCADE`, so a row cannot name another user's item; `granted_by_agent_id` (NULL); `via` is `handoff`, `channel` or `waiting_on`; `at` defaults to `now()`. Index `(user_id, agent_id)`. The owner and the assigner are columns of the item and have no row here.
- **`runtime.work_item_fact`**: `id` (primary key); `(item_id, user_id)` (composite foreign key with cascade, as above); `claim` (1 to 300 characters, none of CR, LF, VT, FF, U+0085, U+2028 or U+2029); `observer_agent_id` (NOT NULL); `source` is `self`, `runtime` or `relayed`; `relayed_from_agent_id` is set exactly when `source = 'relayed'`; `ref_kind` and `ref_value` are both NULL or both set and pass `work_ref_ok`; `task_id` (NULL, no foreign key); `tainted` (NOT NULL, default false); `at`. A unique index on `(item_id, observer_agent_id, md5(claim), coalesce(ref_value, ''))` makes a repeated claim by the same observer about the same ref one fact. Index `(item_id, at)`. A fact carries one `tainted` flag; the round's taint labels that the transition wake needs (Transition wake, Taint) are not a column in WP1: WP2 records them as label strings in the event payload or adds a column by a later migration.
- **`runtime.work_ref_ok(kind, value)`**: `git_commit` needs `^[0-9a-f]{40}$`; the value is at most 200 characters for kinds to come; every other kind returns false, and NULL input returns false rather than NULL. A later kind widens it with `CREATE OR REPLACE`; rows already stored are not checked again.
- **`runtime.task`** gains `work_item_id` (ulid, NULL) and `work_item_rev` (integer, NULL), with no foreign key because tasks are purged separately, and an index on `work_item_id` where it is not NULL. WP4 fills them when it creates a wake task.
- **Purge.** `runtime.purge_agent_work_items(agent)` (a `SECURITY DEFINER` function, called from the `agent.deleted` subscriber next to `purge_agent_plans`) deletes the items the agent owns, deletes its access rows, and sets its `assigner_agent_id` and `waiting_on_agent_id` references to NULL. `runtime.purge_done_work_items(interval)` deletes done items whose `done_at` is older than the interval, at most 500 per call and oldest first (0291, 0320; one statement over a large backlog could pass the statement timeout); its caller passes 30 days and calls again, each call in a transaction of its own, while a call deletes a full batch. WP6 PR4 schedules it: agent-runtime runs a timer (`src/work-item-purge.ts`; hourly and 30 days by default, `WORK_ITEM_PURGE_*` settings with a kill switch, one pass at a time across replicas through an advisory lock) that lists the users with a done item past the retention through `runtime.work_item_purge_users` (0285, a definer function that returns user ids only; its read of the table is admitted by the `done_sweep_read` policy for done items older than 30 days, only inside that function) and calls this function once per user in that user's own transaction; one user's failure is counted, logged without the user id, and does not stop the others. Deleting a user removes the user's items through `runtime.purge_user_dev_settings`, as for the plan store.

### Tool route

- A first-party tool `work_item`, executed by `agent-worker` through the functions above, in the same way as the plan tool (`services/agent-worker/src/plan/queries.ts:12`, `executor.ts:176-178`). The Guard lists it as worker-executed (`services/policy-guard/src/eval/mod.rs:154-165` is the list to extend).
- Handing an item to an agent names it by handle. The worker must turn the handle into an agent id, which it cannot do today (finding 3). The smallest read-only lookup is a `SECURITY DEFINER` function in schema `registry`, owned by `registry_owner`, filtered on the caller's `app.user_id`, executable by the new role. It follows `registry.room_author_handles` (`db/migrations/0088_rooms_tool.sql:43-56`). The registry owns it.

### Taint

- **Reading an item taints the reader like reading a plan, with no exemption.** The Guard already counts `plan@1:show` as bringing outside content (`services/policy-guard/src/eval/taint.rs:129-131`, `:187-189`). `work_item` reads join that test.
- **No taint exemption for writes.** The destinations whose writes are exempt are a fixed list (`taint.rs:49-63`, including `INTERNAL_PLAN_DESTINATION`). `internal:work_item` is not added to it. A typed field (state, ref) is not exempt either; that is deferred.
- **Writes are lifted to ALLOW only in enforce mode.** A tainted write asks. It is lifted only when the destination gate enforces, in the way `rooms@1:post` and `ask_user@1:ask` are (`lift_room_post`, `taint.rs:117-130`; `lift_handoff` at `:109-115`). In `off` and `shadow` a tainted write asks. The tool ref is added to `lift_room_post`.

### Transition wake

A state change that addresses another party wakes that party, without a message and without a chat.

- **Event.** The definer function inserts an internal event of type `work_item.transitioned` in the same transaction as the state change. The payload carries ids and states only (item id, from, to, acting agent, acting task, the origin thread id), never item text. The function runs as `runtime_owner`, which already holds `INSERT` on `event_log.event` (finding 4).
- **Subscriber.** A new `agent-runtime` subscriber reads that type and creates the recipient's task through `createTaskFromSeed` (`services/agent-runtime/src/routing.ts:326-350`).
- **Dedupe** is on `(source_event_id, owner_agent_id)`, the existing unique index `task_source_event_owner_key` (`db/migrations/0013_message_path.sql:24-25`, used by `services/agent-runtime/src/routing-task-sql.ts:25`). A replayed event creates no second task.
- **Snapshot state block.** The task prompt holds a block with the item's state at wake time, read by the subscriber, framed as data in the way `frameAgentMessage` frames a message (`agent-wake.ts:209-218`). The agent does not need the transcript to know where the item stands.
- **Taint.** The wake carries the sender's taint, both the inherited part and the round's own. The recipient task is created with the acting task as its parent (`run: { parentTaskId }`, `agent-wake.ts:240`), so `lineageOf` (`services/agent-runtime/src/run-id.ts:62-68`) copies the stored taint and the unattended fact. That is the inherited part only. The round's own taint is not in the stored column in `off` and `shadow`: `taintOf` (`services/agent-worker/src/activities/taint.ts:35-56`) marks a round `web` after a `web_fetch` in every mode, but `policy.taint_task` is called only for the labels the Guard writes (`labels_to_write`, which in those modes is non-empty only for MCP tools; `record.rs:303-322`). A message wake covers the gap by passing the sender's round taint as `input.taint` (`agent-wake.ts:244`, united at `routing.ts:239`). A subscriber-created wake has no such input, so **the definer function records the round's taint labels, passed by the worker as part of the taint flag**, on the transition fact or as label strings in the event payload (labels only, never item text). **The subscriber passes them as `extra` to `lineageOf` and as `taint` on the Guard wake proposal.** A transition wake and a message wake then carry the same taint in every gate mode. Without this, in `shadow` an agent steered by an attacker page could write a note and a transition, the user approves the ask, and the recipient starts untainted. If any fact on the item has `tainted = true`, the snapshot block also marks the recipient tainted. This is a requirement of WP2 (record the labels) and WP4 (pass them).
- **Lineage.** The task is created with `hop = 0` and `correlation_id = NULL` (finding 2). `requested_by` is `agent:<acting agent id>`, so the Guard keeps treating the task's goal as untrusted (`services/policy-guard/src/store/mod.rs:116-130`). **This is load-bearing.** Item wakes start at hop 0, and `TaskPrincipal::goal_trusted` treats a hop-0 goal as the user's own unless `requested_by` starts with `agent:` (`services/policy-guard/src/store/mod.rs:121-128`). A wake task that lost `requested_by` would run with a trusted goal. WP4 must include a named test, `work_item_wake_keeps_requested_by_agent`, that a task created by the item subscriber has `requested_by = agent:<acting agent id>`.
- **Guard.** The wake is proposed to the Guard as a message wake (`guardAgentWakeClosed`, `agent-wake.ts:121-140`), so the taint rules above apply.

### Item wakes have their own budget

Item wakes do not use the chat hop limit or the per-correlation cap. Both are keyed on a correlation id, and a transition wake has none (`routing.ts:187-195` skips the cap for a null correlation id).

- **Budget.** Both caps default to 0 (no cap), by user decision (PR #183). The caps are a per-item count and a per-recipient count, both over a rolling 24 hours; the original defaults were 12 per item and 6 per recipient. With no cap, nothing counts wakes, and the remaining bound on a hand-back-and-forth loop between two agents is the per-agent spend limit ($10 a day and $100 a month by default). That limit bounds cost, not the number of wakes: it does not apply when a user sets no limit, or to calls the system cannot price. Coalescing allows only one unfinished wake per recipient and item, which serialises a loop but does not shorten it. An operator can set `WORK_ITEM_MAX_WAKES_PER_ITEM` and `WORK_ITEM_MAX_WAKES_PER_RECIPIENT` to 1 or more to turn a cap back on; a high per-item cap (for example 200) is an optional safety net that only a runaway loop would reach.
- **Where it is checked.** In the subscriber, which is the trusted side. The tool never counts and an agent cannot raise its own limit.
- **Where it is configured.** Environment variables in `services/agent-runtime/src/config.ts`, with defaults from `packages/runtime-contracts`, next to `DEFAULT_AGENT_MESSAGE_LIMITS` (`packages/runtime-contracts/src/agent-message.ts:41-46`) and the existing variables (`config.ts:115-135`; `agentMessageLimits` at `:264-275`).
- **A stop keeps the state.** A wake over the budget is not delivered, and the state the agent set is kept. The stop clears when the window rolls.
- **The notice goes to the owner once per window.** The first dropped wake of a window writes the runtime fact and notifies. Later drops in the same window stay quiet until the window rolls.
- **The notice route is chosen: a plain message from the owner agent, in the owner's chat with that agent. This holds for every item, not only items with no room.** The existing drop note has a closed list of reasons, and it renders only in the thread it names, which for an item without a room is a fresh thread the user does not look at (finding 1, "Where the drop note renders"). The notice is therefore written as an agent message in the thread `latestAgentThread` returns for the owner and that agent, as routine delivery does (`services/agent-runtime/src/context-routine-delivery.ts:36`). It needs a runtime-side writer, which does not exist yet (finding 1). WP4 builds it.
- **The notice text is fixed.** It is a fixed template plus the item id and the counts. It contains no text an agent wrote (no title, note or ref), because the owner agent later reads that thread as its own turns.

### Origin and the thread

- The item stores `origin_thread_id` and `origin_room_id` when it is created.
- **A room origin** wakes the agent in the origin thread. The agent then accepts the room transcript, because a room is a thread and a woken task there reads the longer transcript (`services/agent-runtime/src/build-context.ts:71-75`, `:106-109`).
- **A non-room origin** uses a fresh thread plus a one-line runtime fact naming the origin. A second agent is not put into a user's one-to-one chat thread: nothing there rejects it, and nothing ties a thread to one agent, so the other agent would read and write into the first agent's chat (finding 6).

### A held wake

When the gate is `off` or `shadow` and the waking task is tainted, through an MCP tool or by inheritance, the Guard asks and the wake is held (finding 7). A held wake is recorded in three visible places:

1. a `runtime` fact on the item;
2. an `agent.message.dropped` event with reason `taint_held`, written through `recordWakeHeld` (`agent-wake.ts:299-313`), which the chat shows as a system note when it names the thread;
3. a structured warning log (`logCapped`, `services/agent-runtime/src/agent-message-dropped.ts:101-110`).

**Built in WP4b (subscriber follow-up):** no writer of a `runtime` fact exists (`work_item_fact` accepts `self` and `relayed` only from the worker, and the runtime has no function that inserts a `runtime` fact), so item 1 is not built. The narrowest visible record is item 2: the `agent.message.dropped` event carries the item id (`workItemId`), and the chat note for it reads "approving this does not wake @x; ask the owner to re-run the transition". A runtime fact writer is a separate change.

**Built since (WP6 PR5, #1227, `0286_work_item_runtime_fact.sql`):** item 1 exists. A held wake leaves a `runtime` fact with the code `taint_held`, written through `runtime.work_item_runtime_fact` (`services/agent-runtime/src/work-item-runtime-fact.ts`).

The notice says that approving the Guard's approval does not wake the agent. `services/agent-runtime/src/held-wake-approval-subscriber.ts` cannot resume a work-item hold yet: it finds the held wake's source only among `agent.reply` and `room.pause_resumed` events (`:43-46`) and returns quietly when it finds none (`:74`). The resume branch is deferred.

**Built since (#261):** the subscriber also reads `work_item.transitioned` events, and approving a `taint_held` work-item wake retries it through `wakeApprovedWorkItem` (`services/agent-runtime/src/work-item-subscriber.ts`). The current checks in `wakeRecipient` can still skip or hold the retry, for example when the item has changed since, the recipient opted out or already has a queued wake for the item, or a wake limit is reached. Nothing is retried when `WORK_ITEM_WAKES_ENABLED` is off. The chat note (`apps/web-app/src/chat/workItemNote.ts`) and the budget notice (`services/agent-runtime/src/work-item-notice.ts`) still carry the old text.

### Rollout

- The tool ships to every catalogue (a global catalogue row, in `FIRST_PARTY_TOOL_IDS`) but was granted only to the owner's four dev agents during the dev-team trial.
- **Default-on (WP6).** PR1: `work_item` is a new-agent default with all seven actions (it leaves `SETUP_ONLY_TOOL_IDS`), is not part of a sub-agent's default grants (deleting a sub-agent purges its items) and is never grantable to one (`work_item:*` in the Guard's `NEVER_GRANTABLE_TO_SUB_AGENTS`; a sub-agent's call is refused with `work_item_lead_only` anyway), and `WORK_ITEM_WAKES_ENABLED` defaults to on in code (`false` or `0` turns it off; any other value is off with a warning). **Accepted consequence (security review of PR1, I1):** with the tool a default, any new agent can wake any other agent of the same user by handle through an item, not only its delegation targets. This is a design decision: handles resolve only within the one user, and the budget above bounds it only if an operator sets a cap. By user decision the caps default to 0 (no cap), so by default the remaining bound on a loop of wakes is the per-agent spend limit ($10 a day and $100 a month by default), which limits cost and not the number of wakes. `WORK_ITEM_MAX_WAKES_PER_ITEM` and `WORK_ITEM_MAX_WAKES_PER_RECIPIENT` at 1 or more restore a cap. A user who does not want an agent woken removes its `work_item` tool. PR2: a migration with a backfill gives every existing agent the tool. Channel integration is deferred to WP6b. PR5: a wake that does not run (coalesced, held, denied, Guard unavailable, no active version, wake limit; opted out once PR3 lands) leaves a fact with source `runtime` on the item through `runtime.work_item_runtime_fact` (0286), with a fixed text per code and no agent text.

## Deferred, not lost

1. Held-wake resume branch in `held-wake-approval-subscriber.ts`. **Built (#261).**
2. The user as assigner, and manual release of a budget stop.
3. The plan link.
4. A taint exemption for typed fields.
5. Per-user limits as a table next to the gate switches.
6. Comparing the pinned ref with what GitHub reports at merge (the #1147 failure), scheduled straight after the dev-team trial. **Built (WP5b, #1206, #1208, #1209, #1210 and #1212):** `services/policy-guard/src/api/pr_probe.rs` compares the pinned refs of linked items with the head, and the merge is sent with `expectedHeadSha`.
7. Channel integration for `send_agent_message`, room posts and `delegate_task`.
8. Board UI.

## Findings from WP0

Read at `c82e15a60a254a98b344f9e9448ee5b83e00550f`. Citations are `path:line`.

### 1. The failed-task notice is for agents, not for the user, and only for a direct message

- `createTaskFailedReturnSubscriber` selects `task.failed` events (`services/agent-runtime/src/agent-reply-return.ts:33`, `:353-362`) and turns each into a fixed notice (`:75-81`).
- It acts only when the failed task was woken by a direct `agent.message` whose recipient is that agent: `SELECT_SOURCE` requires the task's source event to be of type `agent.message` and untrusted (`:36-39`), and `isDirectAsk` requires no room, no reply-to and the plain kind (`:87-91`). The notice is a message back to the sending agent (`:253-262`), not a post in a chat.
- **Meaning:** a work-item notice (budget reached, held wake) cannot use this path. A task whose source event is `work_item.transitioned` finds no source and nothing is sent (`:106`).
- **What reaches a user today** is the `agent.message.dropped` event, shown as a note row in the chat (`apps/web-app/src/chat/droppedNotes.ts:60-77`), only when its payload names the thread or the sender's task (`:62-66`). The reasons are a closed list (`packages/runtime-contracts/src/agent-message.ts:18-26`, mirrored in `apps/web-app/src/chat/chatTypes.ts:8-16`, `:74-82`). A budget notice would need a new reason in both lists, or a plain message from the owner agent's chat. **Chosen: the plain message** (see "Where the drop note renders" below for why). The plain message has no runtime-side writer today: the worker writes agent turns (`services/agent-worker/src/activities/step-events.ts:129-133`; the routine copy in `routine-delivery-copy.ts:19-22` is the nearest precedent), so a runtime-side writer is new. A read of a database migrated from main 508281d0 shows that `runtime_insert_types` (the `runtime_service` insert policy on `event_log.event`) allows no `agent.reply`, and the only roles with `INSERT` on `history.interaction_turn` are `agent_worker_writer` and `history_owner`. So WP4 must either add a narrow insert policy and grant for the runtime, or run the write through a worker activity. Which of the two is decided in WP4. UNVERIFIED: that the web app renders an `agent.reply` with a new `via` value as a plain agent message (`apps/web-app/src/chat/chatTypes.ts:277` names only the routine one), and that `listAgentThreads` (`packages/db/src/agent-threads.ts:16-25`) lists a thread that holds only such a notice. The second matters only when the owner has no 1:1 thread yet.

**Where the drop note renders (read at main 508281d0).**
- `applyDropped` shows the note only when the payload's `threadId` equals the thread being viewed, or when the payload has no `threadId` and its sender task belongs to the viewed thread (`apps/web-app/src/chat/droppedNotes.ts:60-66`). The thread events query likewise selects `agent.message.dropped` by `payload->>'threadId'` (`services/platform-api/src/events.ts:194-196`).
- A plain 1:1 chat opens the agent's latest thread from `listAgentThreads` (`apps/web-app/src/chat/useThreadChoice.ts:23-27`, `:87-91`). That list holds only threads with a `message.received` aimed at the agent, or an `agent.reply` with `via = routine_delivery` (`packages/db/src/agent-threads.ts:16-25`). A fresh item thread has neither, so it is never the one a chat opens.
- **Answer:** for a work item with no room, the note would appear only inside the item's fresh thread, which the user would see only by opening that thread id directly. A held wake creates no task (see `droppedNotes.ts:55-58`), so the sender-task path does not help either. A room item is different: the room is the thread, and the note shows there.

### 2. Null correlation id is tolerated by every reader found; `hop = 0` needs `requested_by` to stay untrusted

- The columns: `hop int NOT NULL DEFAULT 0 CHECK (hop >= 0)` and `correlation_id public.ulid` with no NOT NULL (`db/migrations/0020_agent_messages.sql:59-60`).
- Null is already the normal state for a user-started task: `TaskSeed.correlationId` is `string | null`, "null for tasks outside an agent conversation" (`services/agent-runtime/src/routing.ts:110-111`, default `null` at `:378`).
- Readers, all null-safe:
  - the send path: `scope.correlationId === null ? 0 : scope.hop + 1`, and the root id when null (`services/agent-runtime/src/agent-message-write.ts:65-71`, `agent-message-caps.ts:27-30`, `agent-message.ts:88-96`);
  - the room reply router: `parent.correlation_id ?? row.id` (`room-reply-subscriber.ts:79-84`);
  - sub-agents and delegations: `correlationId: row.correlation_id` and `?? input.taskId` (`sub-agent-grants.ts:46-48`, `sub-agent-insert.ts:190`, `delegation.ts:258-260`);
  - the wake cap: skipped for null (`routing.ts:189`);
  - the Guard: `hop` is read with `unwrap_or(0)` (`services/policy-guard/src/store/mod.rs:191`); the room-chain lookup requires `correlation_id IS NOT NULL` and so finds no chain for a work-item wake (`services/policy-guard/src/store/room_chain.rs:15-20`).
- No reader of the workflow input was found that carries `hop` or `correlation_id`: a search of `services/agent-runtime/src/workflows` and `packages/runtime-contracts/src` found none (UNVERIFIED beyond that search).
- **Meaning:**
  - A work-item wake starts a fresh chain: a `send_agent_message` from it has hop 0 and a new correlation id. The chat hop limit does not follow an item across a wake, which is why the item needs its own budget.
  - The goal counts as the user's own words when `hop == 0`, `requested_by` does not start with `agent:` and there is no routine (`store/mod.rs:116-130`). The transition wake must therefore keep `requested_by = agent:<id>`; this is load-bearing (see "Transition wake", Lineage), and WP4 carries a named test for it. `skills@1:propose` additionally requires `requested_by = 'user'` and `hop == 0` (`services/policy-guard/src/eval/skills_propose.rs:24-28`), so it stays blocked.
  - No room-chain taint lift applies to the wake (`room_chain.rs:20`), so in a room the wake's messages are held as in any other task.

### 3. The worker has no registry client; a read-only SQL function is the smallest lookup

- `registry_pb.ts:855-859` defines `resolveHandle`, and the registry serves it (`services/agent-registry/src/agents.ts:320-324`, scoped to the `userId` the caller sends). The runtime reaches it through `agentsClient` (`services/agent-runtime/src/runtime-clients.ts:158-170`), which adds the `@` the registry stores.
- `agent-worker` has `@magnet/guard-proto` as a dependency (`services/agent-worker/package.json:21`) but no registry URL or TLS settings: `services/agent-worker/src/config.ts:31-111` lists Guard, Computer, memory-engine, model-gateway and routines-API settings only, and the agent-worker block of `deploy/services.yaml` (from line 481) sets no `REGISTRY_URL`.
- The admin variant of `ResolveHandle` is restricted to `channel-gateway` and `platform-api` (`services/agent-registry/src/admin.ts:53`).
- **Smallest lookup:** a `SECURITY DEFINER` function in schema `registry` owned by `registry_owner`, filtered on the caller's `app.user_id`, executable by `agent_worker_work_item` only, following `registry.room_author_handles` (`db/migrations/0088_rooms_tool.sql:43-56`). It must normalise the handle as the registry does (`services/agent-registry/src/handles.ts:6`, `:30-36`) and leave out archived agents (`services/agent-registry/README.md:44`). It also has to follow a live redirect, as `BY_HANDLE_OR_OWN_REDIRECT` does (`agents.ts:254-257`), or deliberately not. UNVERIFIED: whether the work-item tool wants redirects.
- **Owner:** the registry owns the lookup (schema `registry`, `registry_owner`); the work-item migration only grants `EXECUTE`. A gRPC client in the worker would need a new URL, a TLS trio and a Helm and Compose change, which is more than slice 1 needs.

### 4. A definer function owned by `runtime_owner` can insert the event; the migration must widen two read policies

- `event_log.event` has row-level security forced (`db/migrations/0007_event_log.sql:13-14`) and a permissive `tenant_isolation` policy (`:16-17`) that admits an insert whose `user_id` equals `app.user_id`. The restrictive insert policies named in the migrations apply to named roles (for example `runtime_insert_types ... TO runtime_service`, newest in `0241_runtime_appends_question_expired.sql:25-39`). None is named for `runtime_owner`.
- `runtime_owner` already holds `USAGE` on schema `event_log` and `INSERT` on `event_log.event` (`db/migrations/0051_agent_room_permanent_delete.sql:31-32`). The precedent is `runtime.purge_room`, which inserts `room.deleted` as `runtime_owner` with trust `system` (`0051:63-67` is the registry twin; the runtime one is `:93-96`).
- **So the insert needs no new grant.** What a new migration must add:
  1. `'work_item.transitioned'` in the `runtime_subscriber_read` allow-list, copied from its newest definition, `0240_runtime_reads_question_answered.sql:16-35`. Without it the subscriber silently reads nothing (`0240:3-4`). The drift test `services/agent-runtime/src/subscriber-read-types.db.test.ts:16-18` names `0240` and must name the new file.
  2. `'work_item.transitioned'` in the `NOT IN` list of `scheduler_subscriber_read`, copied from its newest definition, `0235_question_answered_event.sql:28-67`, because the type is platform-internal (`0110_narrow_event_read.sql:11-14`). Add it to `EVENT_TYPES` in `packages/runtime-contracts/src/index.ts:44` (`INTERNAL_EVENT_TYPES` at `:77`); `packages/db/src/narrow-event-read.db.test.ts:26-28` compares the two.
  3. **Required:** an insert policy for `runtime_owner` that is `AS RESTRICTIVE`, pinning type, trust and source: `AS RESTRICTIVE FOR INSERT TO runtime_owner WITH CHECK ((type = 'work_item.transitioned' AND trust = 'system' AND source = 'agent-runtime') OR (type = 'room.deleted' AND trust = 'system' AND source = 'platform-api'))`, modelled on `runtime_insert_types` (`0241_runtime_appends_question_expired.sql:25-27`). **Do not copy `registry_owner_insert_types`** (`0136_account_approval.sql:178-184`): it is `AS PERMISSIVE` (`:180`). Postgres ORs permissive policies, and the permissive `tenant_isolation` (`0007:16-17`) already admits any same-tenant insert, so a permissive copy would restrict nothing. Without the restrictive policy, any `runtime_owner` definer function, including a future bug in the work-item functions that take agent-supplied arguments, could write an event of any type, with trust `user` or `system`, in the caller's tenant. The `room.deleted` branch is there because `runtime.purge_room` (`0051:93-96`, source `platform-api`) is the only `runtime_owner` function found that inserts an event (a static scan of every `CREATE FUNCTION` body in `db/migrations/*.sql` for `INSERT INTO event_log.event`; the other inserters are `registry_owner` functions). The scan does not see dynamic SQL (`EXECUTE format(...)`). Required in WP2.
- The payload must carry `threadId`: the thread of a task is read from its source event's `payload->>'threadId'` (`agent-message-recipients.ts:108-112`; `event_thread_id_idx` at `0013_message_path.sql:20`).

### 5. Newest grant-policy definitions

Highest migration on main is `0258_skill_description_max.sql`, so the next number is 0259. A search of 0242 to 0258 found none that redefines any object below (0242 and 0244 only mention `ask_user` in comments).

| Object | Newest definition | Note |
|---|---|---|
| `user_tool_defaults_tool_id_check` | `0241_ask_user_tool.sql:93-96` | 13 ids, `ask_user` last. Before it: `0222_web_reach_tools.sql:122-124`. |
| `registry_first_party_insert` | `0241_ask_user_tool.sql:100-103` | |
| `registry_first_party_delete` | `0241_ask_user_tool.sql:105-107` | |
| `registry_first_party_update` | `0222_grant_actions.sql:33-40` | Defined only there. Its list has 10 ids (to `'memory'`) and lacks `resolve_link`, `linkedin_jobs` and `ask_user`; those still pass through `registry_tool_visible`. |
| `registry_default_rule_insert` / `_delete` | `0241_ask_user_tool.sql:111-131` | |
| `registry.purge_agent` | `0241_ask_user_tool.sql:133-179` | Its `policy_rule` delete carries the 13-id list (`:166`). It deletes only `registry` and `policy` rows. |

- **Ordering trap.** `0222_grant_actions.sql:27-31` added a clause to `registry_first_party_insert` that bounds `actions` (at most 100, no NULL). `migrate.ts:50` runs files in plain `.sort()` order, so `0222_grant_actions` runs before `0222_web_reach_tools`, whose `:128-131` redefinition, and then `0241`'s, drop the clause. The work-item migration should copy the restored version. Pull request #1165 restores the clause in `0259_grant_insert_actions_bound.sql`; until that merges, copy the clause from `0222_grant_actions.sql:27-31`. (**Since merged:** `0259` is on main.) Impact is low: only the `registry_service` database role can insert a grant, within its own tenant, and the registry's own insert writes no `actions` (`services/agent-registry/src/first-party-grants.ts:174-179`).
- **A new tool's migration copies** the catalogue seed (`0241:14-91`), the CHECK, the insert and delete policies, the two default-rule policies, `registry.purge_agent`, and, recommended, the update policy with the full list (so 7 id lists, not 6). It starts with `SET LOCAL lock_timeout = '5s';` (`0241:12`, tested by `packages/api-contract/src/first-party-tools-ask-user.test.ts:186-193`).
- **Code lists to keep in step:** `FIRST_PARTY_TOOL_IDS` (`packages/api-contract/src/first-party-tools.ts:53-67`) and `FIRST_PARTY_TOOL_SEEDS` (`:202`). Tests that pin positions will break if the new id is appended: `ask-user.test.ts:177`, `first-party-tools-memory.test.ts:106` and `first-party-tools-plan.test.ts:156` (read by a sub-check of WP0, not by the author: UNVERIFIED).
- **The new tables are not in `registry.purge_agent`.** A deleted agent's plans are removed by `runtime.purge_agent_plans`, called from the `agent.deleted` subscriber (`services/agent-runtime/src/agent-deleted-subscriber.ts:25`, `:52-55`; `db/migrations/0177_plan_store.sql:336-356`). Work items need the same: a `runtime.purge_agent_work_items` function and a call next to it.

### 6. Threads: no serialisation for agent wakes, and nothing keeps a second agent out of a user's chat

- **Turn wait.** A task waits for an earlier unfinished task of the same agent in the same thread only if it is user-started: `requested_by = 'user'`, no routine, no parent (`services/agent-runtime/src/thread-turn.ts:28-39`, called at `workflows/task-workflow.ts:292`). A wake task has `requested_by = agent:<id>` (`agent-wake.ts:235`), so it neither waits nor makes others wait. The only unique index on `runtime.task` over these columns is `(source_event_id, owner_agent_id)` (`0013_message_path.sql:24-25`).
- **So two tasks can run in one thread at once**, and do today: `@everyone` in a room wakes up to eight members together (`services/agent-runtime/src/room-routing.ts:99`, `:162`, `Promise.all` at `:204`). Two transitions on one item, close together, wake the same owner twice, because each transition event is a distinct source event. The dedupe stops a replay, not a second transition. The subscriber should skip or coalesce a wake when the owner already has an unfinished wake task for the item; the snapshot block makes the second redundant. Decided in WP4. **Built in WP4b follow-up:** the wake is skipped while the owner has any unfinished wake task for the item (queued too: its prompt already holds the snapshot), and the skip is recorded as an `agent.message.dropped` event with reason `wake_coalesced` and the item id, shown as a chat note. It is not silent: the open task does not see the later change, and a task stuck in `awaiting_approval` would otherwise lose every later wake without a trace. Coalescing only while the task is `queued` was rejected: a queued task has its snapshot too, so the later change would be lost just the same. **Built in WP6 (PR3): an agent without the `work_item` tool is not woken.** Removing the tool from an agent is its per-agent opt-out. The subscriber reads the recipient's active definition from the registry before the coalesce check, the pause, the budget and the Guard; a tool list without `work_item` (an empty one too) skips that recipient and records an `agent.message.dropped` event with reason `recipient_opted_out` (ids only), shown as a chat note. The state the actor set is kept, the other recipients are still woken, and the tool list is authoritative, an empty one too: it opts the agent out. Not an opt-out: an agent with no active definition (empty `definitionVersion`; the registry then also sends an empty list, so it is held as `no_active_version` as before) and an agent the registry does not know (archived or deleted: skipped as before). A reply with no tools field, which only a test double sends, is not an opt-out either. **Switching the wakes off and on again** keeps the `work-item-router` cursor, so the backlog logged while it was off is replayed (the budget still caps it); deleting the cursor row before turning it on skips it. An age cap was left out: it would need its own drop reason, note and setting, and the replayed wake shows the item's current state, not the old one.
- **A second agent in a non-room user chat is not rejected.** The history query reads by `thread_id` only, not by agent (`services/memory-engine/src/context.ts:107-114`). The worker inserts a turn with whatever thread and agent id it is given (`step-events.ts:37-40`, `:129-133`). Row-level security on `history.interaction_turn` is per user only (`db/migrations/0008_history.sql:12-15`), `agent_id` is nullable (`:6`), and no later migration adds a constraint on threads. Only `agent_message` ties a room to its thread (`agent_message_room_thread`, `db/migrations/0036_room_messages.sql:9-10`).
- **Meaning:** an agent woken into another agent's one-to-one thread would read that agent's turns as plain turns (UNVERIFIED: that they would look like its own earlier replies) and its reply would land in that chat. Hence the fresh thread for a non-room origin. Normal agent messages avoid this the same way: a direct message gets a new thread, its own message id (`agent-message-write.ts:65-72`).

### 7. Gate mode (`gate-mode.ts`) decides taint marking in the worker; the hold is the Guard's

- `services/agent-worker/src/guard/gate-mode.ts` has no gate mode of its own. It reads the Guard's mode through a 30-second cache (`:1-3`, `:9`). A mode it cannot read counts as enforce, because extra taint fails safe (`:1-3`, `:108-110`, `:117`); only a healthy answer of `off` or `shadow` leaves today's taint. Only `enforce` counts as enforced (`:88`).
- It controls which taint labels the worker marks: turn and pin taint read into a round (`services/agent-worker/src/activities/taint.ts:150-165`), read results (`:203-204`; an MCP result is always tainted) and VM output (`untrusted-output.ts:261`). It never holds a message.
- **The Guard holds.** The mode is `GATE_MODE`, default `off`; production refuses it unset, and refuses `off` unless `GATE_MODE_ALLOW_OFF=1` (`services/policy-guard/src/config.rs:114-125`, `:154-168`).
  - For a `MESSAGE` proposal (`agent-message-guard.ts:75-87`) from a tainted task, `message_decision` (`services/policy-guard/src/api/decide.rs:289-300`) evaluates the message; a non-read ALLOW with taint becomes an ASK at the taint stage (`taint.rs:76-90`).
  - `agent_evaluated` then calls `lift_handoff` (`decide.rs:332-335`): the taint ASK becomes ALLOW only when the mode is `enforce` (`taint.rs:109-115`).
  - **In `off` and `shadow` the tainted message asks**, so the caller sees `awaiting_approval` (`agent-message-guard.ts:96-100`) and the wake side holds as `taint_held`. Two things lift the ASK in any mode: a room-chain scope that covers the recipient and a skip-all switch (`eval/switches.rs:95-105`).
  - The new taint labels from a read are written only in `enforce`, except for an MCP tool, which is written in every mode (`taint.rs:202-213`). So in `off` and `shadow` a work-item read does not taint by itself; a task tainted through an MCP tool or by inheritance still holds.
- **The brief's earlier design cited `gate-mode.ts` for the gate mode.** That file only tells the worker whether to mark new taint; the hold lives in the Guard's evaluation above.

### The number #1147

- `#1147` on GitHub is the merged pull request "feat(temporal): opt-in TEMPORAL_PAYLOAD_STRICT refuses unencrypted payloads (Refs #946)". It is the stale-approval miss. The event times below (UTC, 28 Nov) are from the pull request's GitHub timeline.
  - 10:33:49: force-push to `efd07450`.
  - 10:33:54: the infosec approval lands on `b01e4aa1`, five seconds after the head had already moved.
  - 10:34:34: infosec posts "do not merge at efd07450".
  - 10:34:42: force-push back to `b01e4aa1`.
  - 10:34:53: merged as `57254cb2`. The merged tree `bbc4f3a6` equals the tree of the approved `b01e4aa1`.
- **The miss:** for about 50 seconds an approval matched a different commit than the pull request head, and nothing tied the approval to a sha. The merge came out right only because the head was restored 11 seconds before merging.

## WP2 as built (migrations `0261` and `0262`)

Where the build differs from the text above or from the WP2 brief. The ADR wins; each item says what was done.

- **Event trust and source.** The brief said trust `untrusted`; finding 4 pins trust `system`, source `agent-runtime` in the restrictive insert policy. Built as the ADR: `system`. Who acted is in the payload (`actorAgentId`), and the WP4 subscriber, not the event, makes the woken task untrusted.
- **`threadId` in the payload.** The brief's strict payload had no `threadId`; finding 4 says the payload must carry it. Built with an optional `threadId` (the item's origin thread, absent when the item has none). Nothing else is added.
- **The restrictive insert policy has a first branch `current_user <> 'runtime_owner'`.** A policy `TO runtime_owner` also binds every role that inherits it, and the migrator role does (`0001`); without the branch 29 existing DB tests that seed events as the migrator fail. A definer function runs as `runtime_owner`, so it is held to the two types. `brain-feedback-events.db.test.ts` now lists `runtime_owner` among the narrowed writers.
- **Taint labels.** The worker passes a boolean, so a tainted round is recorded with the label `web` (the Guard's only label) plus any label already in `task.inherited_taint`, at most 8. The `work_item_fact` table still has only the boolean `tainted`.
- **Lookups for a relayed fact, a handoff and a waiting agent.** The brief gives agent ids, not handles, so the handle lookup of finding 3 is not built (it belongs to the tool). Two one-value definer lookups are added instead: `registry.agent_live(ulid)` and `event_log.event_thread_id(ulid)`, executable by `runtime_owner` only.
- **`work_item_fact` repeats.** The same observer saying the same claim with the same ref value again returns the first fact (`created: false`); this keeps a retried tool call from filling the 200-fact cap. It is a unique-fact dedupe, not in the brief. **Caps (0292):** an item holds at most 200 facts written by agents (`self` and `relayed`) and, apart from them, at most 50 `runtime` facts (`runtime.work_item_runtime_fact`, which returns false at the cap), so neither can use up the other's room. The prompt shows every runtime fact and the newest 20 agent facts (0294).
- **`work_item_update` with the ref the item already has** changes nothing: no rev bump and no event.
- **WP5b (0267): pull request link.** `runtime.work_item.pr_repo_key` (lower-case `host/owner/repo`) and `pr_number` (1 to 2147483647) are both NULL or both set; `work_item@1:update` takes `pr: {repo, number}` or `null` besides `ref` (owner only, not on done items, rev bump and a `refChanged` transition event on a change, none for the same value, the item tainted when the caller is). The Guard reads the pinned refs of the user's not done linked items through `policy.work_item_pr_refs` and, at a `merge_pr` call, blocks with `work_item_ref_mismatch` unless every one equals the head its own probe reads (`gate_probe_failed` when the probe cannot be read, `pr_args_unreadable` when the call's repository or pull request number cannot). The ref check is also enforced at the code host's side: the Guard sends the probed head as the merge's `expectedHeadSha` (catalogue `devArgs.head_sha`), blocks with `pr_expected_head_mismatch` when the agent sent another one, and notes the sent head in the `tool.outcome` event.
- **`work_item_snapshot`** returns the prompt view and the recipient's role (`owner`, `assigner`, `waiting_on`, `handed`), and NULL for a non-party. Its facts are every runtime fact first, then the newest 20 agent-written facts, each group oldest first (0294; before it, the newest 20 of any source, so an agent could push a runtime notice out of view with 20 facts of its own). `fact_count` counts all facts, so the agents' total is `fact_count` minus the runtime facts shown. The wake frame words its heading from that: `facts (all R runtime, then the newest N of M written by agents):` when agent facts were left out, `facts (newest N of M):` when no runtime fact is shown, `facts (N):` when nothing was left out (0295 corrects a 0294 header comment that called the old "newest N of M" line still true). `runtime_service` only.

## WP2 review fixes (migrations `0262` edited before merge, `0263`)

From the security review of the WP2 pull request.

- **Done needs the assigner it was proposed to.** `work_may_move` lets the assigner take `done` only from `waiting` on itself. Before, a handoff made the old owner the assigner, and the owner could hand an item off and then confirm its own work. A handoff now keeps a distinct existing assigner, so whoever assigned the work keeps the right to confirm it; only an item with no assigner gets the old owner as assigner.
- **Taint on every write.** `work_item_state`, `_handoff` and `_update` set `item.tainted = tainted OR caller.tainted`, as create and fact do. A repeated fact from a tainted caller no longer drops the taint: the existing fact and the item are marked tainted.
- **Fact dedupe key** now includes `ref_kind`, `source` and `relayed_from_agent_id` (`0263`), so a relayed claim is not swallowed by an earlier self claim of the same text.
- **Purge bumps `rev` and `updated_at`** on both UPDATEs (`0263`). An item that waited on the purged agent moves from `waiting` to `open`; a `blocked` item stays blocked. An item that lost its assigner can then be finished by its owner.
- **`registry_owner` may not append `work_item.transitioned`** (a RESTRICTIVE policy, `0262`); its own insert policy (0136) is permissive.

## Build order

Each work package is one pull request, in this order.

- **WP1. Tables and role.** The three tables, the role `agent_worker_work_item` with no table privilege, `work_ref_ok`, row-level security, and `runtime.purge_agent_work_items`.
- **WP2. Worker functions.** The `SECURITY DEFINER` functions (create, show, list, note, transition, hand over), the registry handle lookup, and the transition event insert with its read-policy changes and the required `AS RESTRICTIVE` insert policy for `runtime_owner` (finding 4). The transition function records the round's taint labels (Transition wake, Taint).
- **WP3. Tool and Guard.** The tool, its catalogue row and migration (finding 5), the Guard's worker-executed list, the taint rules (no exemption, lift in enforce only), and `internal:work_item` as a destination.
- **WP4. Wake path.** The subscriber (which passes the recorded taint labels to `lineageOf` and to the Guard wake proposal), the snapshot block, dedupe, the budget check and its configuration, the budget notice (a plain message from the owner agent, with a runtime-side writer; fixed template plus the item id and counts, no agent-written text), the held-wake record, and a named test that a work-item wake task keeps `requested_by = agent:<id>`.
- **WP5. Dev-team trial.** Grant to the owner's four dev agents only.
  - **Built as a hand grant, with no migration.** A migration cannot name the owner's four agents, and a backfill would grant every tenant's agents. The owner grants the tool agent by agent with `PUT /v1/agents/:id/tools`, listing `{ tool_id: 'work_item', version: 1, actions: [...] }`. The registry's allowlist sync writes one `allow` grant with exactly those actions and no always-ask rule. Because `work_item` is in `SETUP_ONLY_TOOL_IDS`, platform-api refuses a new grant with 422 `tool_not_available` while `NATIVE_DEVELOPMENT` is off; an agent that already holds it keeps it. No setup, no new-agent default and no existing agent gets it. Dropping the tool from the allowlist removes the grant. `services/agent-registry/src/first-party-grants-work-item.db.test.ts` pins the sync (all seven actions, a read-only subset, one agent and no other, removal and re-add, an unknown action refused); `flagged-tools.test.ts` pins the flag.
  - **What the grant does not do.** The wake subscriber stays off until the operator sets `WORK_ITEM_WAKES_ENABLED` (WP4b), so a granted agent can read and write items but no transition wakes anyone. Nothing here was run against a deployed database, and the four agents were not granted by this change.
  - **5b. Ref check against GitHub.** Compare the pinned ref with what GitHub reports at merge. Scheduled straight after the trial. **Built** (see "WP5b (0267)" above).
- **WP6. Default-on.** PR1: new-agent default, wake switch default on, no sub-agent default grant. PR2: backfill migration for existing agents. Channel integration for `send_agent_message`, room posts and `delegate_task` is deferred to WP6b (not built; no design yet).
- **WP7. Docs and UI.** Architecture docs, and the board UI.

## Consequences

- One row says where a piece of work stands, who may see it and who said each fact, and a state change costs one small wake rather than a retold task.
- The Guard's taint rules apply to items in full. The price is that a tainted agent's item writes ask until the gate enforces.
- A wake chain through items is bounded by the per-agent spend limit by default (the wake caps default to 0, no cap), and by the wake caps too when an operator sets them; agents cannot touch either. A held wake cannot be released by approval until the deferred branch ships.
  - **Built since (#261):** approving a held wake retries it. Current checks can still skip or hold the retry (see "Built since (#261)" above).
- The new tool adds one entry to seven id lists in one migration, and each later first-party tool will do the same until those lists share one source.

## Not verified

- The workflow input carries no `hop` or `correlation_id` beyond the search stated in finding 2.
- Whether any `runtime_owner` function other than `runtime.purge_room` inserts an event through dynamic SQL (`EXECUTE format(...)`) (finding 4). The static scan found none.
- Whether the work-item lookup should follow a handle's live redirect (finding 3).
- No code was run for the findings above. WP1's migration `0260` was applied to a scratch database only, not to any shared or deployed one.
