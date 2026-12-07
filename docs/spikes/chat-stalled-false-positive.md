# Chat "No response" (stalled) cards on healthy room tasks

Incident: room chat on a self-hosted instance, 2026-11-10. Two cards, "No response from the coordinator agent."
and "No response from the developer agent.", reason `stalled`, Time 3:21 PM CET (14:21 UTC). Tasks:
`<coordinator-task-id>` (the coordinator agent, agent `<coordinator-agent-id>`) and
`<dev-task-id>` (the developer agent, agent `<dev-agent-id>`). Both tasks completed
normally (14:25:58.989 and 14:28:19.638).

All times are UTC. Code paths are relative to the repo root. Evidence tags: CODE = read in this
worktree; DB = read-only SELECT on the deployment's `event_log.event` (types, times, ids, presence
of fields only); LOG = saved container logs 14:00-14:40 and `docker logs` read on the host.

## 1. Root cause per agent

Both agents have the same root cause; they differ only in which phase was silent.

- **Coordinator agent:** the browser marks a room task stalled after 60 s with no event naming it
  (`apps/web-app/src/chat/useTaskTimers.ts:6-9,26-46`), but the worker writes no event while a
  model call is in flight (`services/agent-worker/src/activities/step.ts:306-324`). This task's
  calls ran 117.6 s (14:20:54.751 -> 14:22:52.392) and 124.2 s (14:22:52.504 -> 14:24:56.688), so a
  healthy task crossed the 60 s line.
- **Developer agent:** the same 60 s detector (`useTaskTimers.ts:6-9,26-46`) fired during one 240.1 s tool
  run (`policy.decision` at 14:23:12.491, then the next row, `tool.outcome`, at 14:27:12.588). The
  Guard writes its row before the tool runs (`services/policy-guard/src/api/record.rs:80-85`) and
  computer-runtime writes its row after (`services/computer-runtime/src/pg/actions.rs:61-67`).
  Nothing is written in between.

The common cause: the stall detector uses "no event-log row for 60 s" as its liveness signal. The
only real liveness signal is the step's 10 s keep-alive
(`services/agent-worker/src/activities/checkpoint.ts:14-15`, started at `step.ts:291`), and it
spans model calls and tool rounds. But it goes to Temporal only and never reaches the browser.

The puzzle in the brief resolves on link (c). The roughly 5 s cadence of the developer agent ran only from
14:21:49.607 to 14:23:12.491, and then 240 s of silence followed. Also, the card Time is the row's
mount time, not the stall time (`apps/web-app/src/chat/RoomPlaceholders.tsx:27`), so a "14:21"
card was drawn at 14:22 or later. Links (a) and (b) hold (section 3, H2 and H3).

## 2. Evidence timeline (UTC)

How the client counts. An event is "news" (it resets the 60 s clock) when it is not an agent
message, its id is not in `seen`, and `payload.taskId`, or else the frame's `task_id`, is in
`state.pending` (`apps/web-app/src/chat/chatState.ts:328-335`,
`apps/web-app/src/chat/taskClocks.ts:55-63`). The type does not matter. `task.created` opens the
clock (activity 0) but is not news (`chatState.ts:229-249`, `taskClocks.ts:39-44`). A matching
`agent.reply` or `task.completed` closes the task (`chatState.ts:283-284,293-294`).

Row facts (DB). Every row below has the `task_id` column equal to its task and the same `user_id`
as its `task.created`. `policy.decision` rows have no `payload.taskId`, so the client keys them by
`task_id`. All other rows have `payload.taskId` equal to the task. The "visible to stream" column
comes from the impersonation test in section 3 (H3): the same per-type counts as superuser. The
"counted" column assumes the frame reached the browser while the room was open (see H3 and H4).
For whole-second `tool.outcome` rows, the time shown is the ULID time.

### Coordinator agent `<coordinator-task-id>`

| UTC | Rows (type, source) | task id on wire | Visible to stream | Counted by client |
|---|---|---|---|---|
| 14:09:58.060 | `task.created` (agent-runtime), `payload.threadId` = room, `ownerAgentId` = coordinator | y | y | opens clock (not news) |
| 14:10:21 - 14:12:25.791 | 3 bursts: `tool.outcome` (computer-runtime, agent-worker), `policy.decision` | y | y | y |
| 14:13:51 / 14:15:20.104 / 14:18:48.187 | single `tool.outcome` + `policy.decision` pairs | y | y | y |
| 14:18:56 - 14:19:23.878 | 3 bursts `tool.outcome` + `policy.decision` | y | y | y |
| 14:20:53.498, 14:20:54.751 | `policy.decision`, `tool.outcome` | y | y | y |
| (silent 117.6 s: model call, gateway `tool_use` completion 14:22:52.368) | none | - | - | - |
| 14:22:52.392, 14:22:52.504 | `policy.decision`, `tool.outcome` | y | y | y (revives) |
| (silent 124.2 s: model call, gateway completion 14:24:56.663) | none | - | - | - |
| 14:24:56.688, 14:24:56.823 | `policy.decision`, `tool.outcome` | y | y | y (revives) |
| 14:25:14.946 - 14:25:15.078 | `policy.decision`, 2x `tool.outcome`, `policy.decision` | y | y | y |
| 14:25:58.910 | `step.model_call` + `agent.reply` (one insert), `policy.decision` .966 | y | y | `agent.reply` closes |
| 14:25:58.989 | `task.completed` | y | y | closes |

Totals 14:00-14:40: 1 `task.created`, 23 `policy.decision`, 22 `tool.outcome`, 1
`step.model_call`, 1 `agent.reply`, 1 `task.completed`.

The same agent had a second task in the same room thread: `<coordinator-task2-id>`, created
14:19:40.712, completed 14:21:42.192. Its `agent.reply` (14:21:42.099, event
`<reply-event-id>`) is the source of the developer agent's delegation. It was not the card's task:
it completed in the same second as the delegation.

Earliest stall moments (last news + 60 s), if this browser had the room open:

- since 14:09:58: 14:13:25.8, 14:14:51.6, 14:16:20.1, 14:20:23.9, 14:21:54.8 and 14:23:52.5.
- The card Time (14:21) means the row first mounted in 14:21 (section 3, H4). If the room view
  mounted at R in that minute, the clock opened at R from history. The first stall is at R + 60 s
  when R < 14:21:52.4 (so between 14:22:00 and 14:22:52). The next stall is at 14:23:52.5 in every
  case. The card cleared at 14:24:56.688 and did not come back (later gaps are 18 s and 43.8 s).

### Developer agent `<dev-task-id>`

| UTC | Rows (type, source) | task id on wire | Visible to stream | Counted by client |
|---|---|---|---|---|
| 14:21:42.157 | `task.created` (agent-runtime, `agent_id` NULL), `payload.threadId` = same room, `ownerAgentId` = the developer agent | y | y | opens clock, row mounts: card Time 14:21 |
| 14:21:49.457 - 14:22:42.303 | `policy.decision` + `tool.outcome` (computer-runtime) every 4-7 s; gateway `tool_use` completions 14:21:49.436 to 14:22:42.284 | y | y | y |
| 14:23:12.472 | `tool.outcome` (the 30 s tool proposed at 14:22:42.303) | y | y | y |
| 14:23:12.491 | `policy.decision` (second tool use from the 14:22:42.284 model response) | y | y | y, last news |
| (silent 240.1 s: the tool runs; no gateway call for this task in 14:22:42.284 - 14:27:17.977) | none | - | - | - |
| 14:27:12.588 | `tool.outcome` (computer-runtime) | y | y | y (revives) |
| 14:27:17.993 - 14:28:04.440 | `policy.decision` + `tool.outcome` every 4-11 s | y | y | y |
| 14:28:19.562 | `agent.reply` + `step.model_call`, `policy.decision` .611 | y | y | `agent.reply` closes |
| 14:28:19.638 | `task.completed` | y | y | closes |

Totals: 1 `task.created`, 22 `policy.decision`, 20 `tool.outcome`, 1 `step.model_call`, 1
`agent.reply`, 1 `task.completed`.

Earliest stall: 14:23:12.491 + 15 s = still working at 14:23:27.5, then + 45 s = **stalled at
14:24:12.5**. The card cleared at 14:27:12.588. The row mounted at about 14:21:42 (or at R, if R
was later), which gives Time 14:21.

Both cards were on screen together from 14:24:12.5 to 14:24:56.7, both showing Time 14:21. This
needs no delivery failure.

## 3. Rival hypotheses

### H1. Long silent model turn: CONFIRMED for the coordinator agent; not the cause for the developer agent

- Claim: one model call of over 60 s emits nothing the browser counts.
- CODE: `budgetedCall` awaits the gateway and writes nothing (`step.ts:306-324`). The round loop
  writes only through tool rows (`step.ts:338-362`). The gateway RPC is unary per the server notes
  (`proto/platform/v1/model.proto:108`; not re-opened).
- DB + LOG: coordinator gaps of 117.6 s and 124.2 s line up with gateway completions at
  14:22:52.368 and 14:24:56.663. Each completion is followed within 25 ms by the `policy.decision`.
- Could have disagreed: any row with this task id (in `task_id` or `payload.taskId`) inside those
  windows. The query matched both keys and returned none.
- Developer agent: its model calls lasted 1-10 s (gateway completions 14:21:49-14:22:42 and
  14:27:17-14:27:49), so H1 does not apply to it.

### H5 (added). Long silent tool run: CONFIRMED for the developer agent

- Claim: one tool execution of over 60 s emits nothing between the Guard's `policy.decision`
  (before the tool) and the `tool.outcome` (after).
- CODE: the Guard row is written with the request's task id (`record.rs:80-85`).
  computer-runtime writes `tool.outcome` after the action, with `task_id` bound
  (`actions.rs:61-67`). The step keep-alive covers this span but goes only to Temporal
  (`step.ts:291,301-302`, `checkpoint.ts:14-15,238-239`).
- DB: `policy.decision` 14:23:12.491, then nothing for this task until `tool.outcome` 14:27:12.588.
- LOG: no gateway call for this task in that span. The 14:27:17.977 completion is the call made
  after that outcome.
- Could have disagreed: a gateway call or any task row inside 14:23:12.5-14:27:12.5. None found.
  computer-runtime logged only 4 INFO lines in 14:23:10-14:27:15 and no warn or error.

### H2. Step events do not bump the clock: REFUTED

- Claim: per-step rows lack a task id the client reads, carry a different id, or are filtered by
  type.
- CODE: the frame carries the row's `task_id` (`services/platform-api/src/events.ts:57-59`).
  `touchTask` reads `payload.taskId`, else `task_id` (`taskClocks.ts:57-58`). It runs before the
  type switch for every non-agent-message event (`chatState.ts:332-335`). Unknown types fall to
  `default` and are not dropped (`chatState.ts:297-298`). The client stream handler has no filter
  (`apps/web-app/src/stream.ts:51-75`).
- DB: all 95 rows of both tasks have `task_id` equal to the task. No row carries a different
  `payload.taskId`. No `approval.*` row exists for either task, so no clock was paused
  (`useTaskTimers.ts:33-35`).
- Could have disagreed: rows with NULL `task_id` and no `payload.taskId`, or a mismatched
  `payload.taskId`. The query selected on either key and printed match flags for both.
- Caveat (server notes, `actions.rs:35-37`, NULL binding not re-checked): `computer.action_*` rows have NULL `task_id` and never count. They are
  not needed, because `tool.outcome` is written alongside them.

### H3. Delivery gap: server-side filtering REFUTED; delivery to this browser NOT SETTLED (not needed)

- NOTIFY: live trigger `event_notify AFTER INSERT ... FOR EACH ROW EXECUTE FUNCTION
  event_log.notify_event()`, with no WHEN clause. The body is only
  `pg_notify('event_log', {id, user_id})`. So rows from every writer (Guard, computer-runtime,
  worker) notify.
- Fan-out: `onNotify` sends to every socket of the row's `user_id`, with no type, task or thread
  filter (`services/platform-api/src/stream.ts:354-371`).
- RLS: platform-api's DB sessions run as `magnet_platform_api` (`pg_stat_activity`). That role
  belongs to none of the RESTRICTIVE SELECT roles (`agent_worker_writer`, `memory_engine_reader`).
  Its only SELECT path is `tenant_isolation` (`user_id = app.user_id`).
- Impersonation (READ ONLY transaction, `SET LOCAL ROLE magnet_platform_api` plus
  `set_config('app.user_id', <task user>, true)` as in
  `packages/db/src/with-user-context.ts:19-20`, rolled back): per-type counts for both tasks are
  identical to the superuser counts. The `fetchEvent` join returned sample step rows with `task_id`.
  Negative control without `app.user_id`: 0 rows, so the test could have disagreed.
- Not settled: whether this browser's socket was connected and received the frames. The server
  does not log normal connects. Traefik has no access log. No `stream.fetch_failed`,
  `stream.listen_reconnect` or `stream.auth_*` lines appear in 14:00-14:40.
- The cards are fully explained with delivery working, so H3 is not needed. The observation that
  would settle it: the coordinator card clears at 14:24:56 and the developer agent card at 14:27:12 if
  frames arrived. A card that stays until task end means frames did not arrive. Browser WS frames
  would also settle it.
- Reconnect facts (server notes, `stream.ts:93-110,243-292`; not re-opened): replay up to 500
  events after the `after` cursor; `resync` otherwise. Catch-up re-feeds the same reducer, which
  dedupes and does not reset clocks (`apps/web-app/src/chat/useChat.ts:159-168,170-176`).

### H4. Clock start and card Time: Time = row mount time CONFIRMED; it explains the 14:21, not the stall

- CODE: `const [at] = useState(() => new Date().toISOString())` (`RoomPlaceholders.tsx:27`). Rows
  are keyed by task id (`apps/web-app/src/chat/Thread.tsx:262-264`) and stay mounted while
  `ThreadList` is mounted (`Thread.tsx:338-341`).
- The chat state lives in `RoomConversation` (`apps/web-app/src/chat/RoomPane.tsx:163-167`). It
  renders only while members are `ready` (`RoomPane.tsx:205-210`). `RoomPane` is keyed by
  `room.id` (`apps/web-app/src/chat/ChatView.tsx:334-336`). Member `refresh` keeps `ready`
  (`apps/web-app/src/chat/useRooms.ts:143-147`). So rows remount only when the room view mounts
  (page load or opening the room).
- When the room view mounts, history replays `task.created` and opens fresh clocks. REST history
  excludes step rows (`events.ts:154-167`).
- Developer agent: mount at about 14:21:42 matches `task.created`. It is not a puzzle once Time is
  understood as mount time. The stall came about 150 s later.
- Coordinator agent: `task.created` was at 14:09:58, yet Time is 14:21. So this browser's room view
  mounted in 14:21 (inference). Traefik shows only one web-app backend selection in 14:00-14:40, at 14:16. So it was likely not a page load
  at 14:21: more likely an in-app open of the room. This affects which coordinator stall the user
  saw (section 2), not whether one happened.
- Could have disagreed: `details.at` taken from `occurred_at` or set at stall time. It is neither.

### Mechanism facts the verdicts rest on (folded from the two spike notes, re-checked where cited)

- Timer: 15 s to `still`, 45 s more to `stalled`. Any key change (phase, activity, approval wait)
  re-arms. A stalled task stays pending, and a later event revives it
  (`useTaskTimers.ts:6-9,26-46,64-73`; `taskClocks.ts:66-69`).
- A task enters pending only via `task.created`, with `payload.threadId` = room and `taskId` set.
  The owner comes from `ownerAgentId` (`chatState.ts:229-262`).
- Only these events count, from the reducer action union and `applyOnce`, per the client notes
  (`chatTypes.ts:325-346`, `chatState.ts:360-383`): unseen non-agent-message events, and every
  `approval.*` event, whose task id is pending. `taskPhase`, `sent`, `phase` and `touch` actions
  never bump. `cancel` and `cancelTask` clear clocks.
- Server emits during a step (complete writer enumeration from the server notes, by
  `INSERT INTO event_log.event` sites):
  - model call: nothing until the step ends (`step.model_call` + `agent.reply` once, at the end);
  - tool call: `policy.decision` before and `tool.outcome` after;
  - computer actions: `computer.action_*` with NULL `task_id`.
- The worker may insert only `step.model_call`, `agent.reply` and `tool.outcome` (live policy
  `agent_worker_insert_types`, RESTRICTIVE; `db/migrations/0113_tool_outcome_events.sql:55-57`).

## 4. The fix I would make (not implemented)

Send the step's existing liveness to the browser as an event-log row, so silence means "not
running" and not "busy".

1. `services/agent-worker/src/activities/step-events.ts`: add `appendAlive(deps, input)`. It
   inserts one `step.alive` row: `task_id` = `input.taskId`, `agent_id`, payload `{ taskId }`
   only (no `threadId`, so REST history keeps excluding it), trust `untrusted`, source
   `agent-worker`.
2. `services/agent-worker/src/activities/step.ts` `loop` (`:281-304`): next to `keepAlive()`,
   start an interval that calls `appendAlive` every 20 s (well under 60 s). Stop it in the same
   `finally`. Insert failures are logged, not thrown. This covers model calls and tool rounds,
   because both run inside `rounds()`.
3. New migration `db/migrations/0136_step_alive_event.sql`: recreate `agent_worker_insert_types`
   with `step.alive` added. Add `step.alive` to the `scheduler_subscriber_read` NOT IN list and to
   `EVENT_TYPES` in `packages/runtime-contracts/src/index.ts`, which
   `db/migrations/0110_narrow_event_read.sql:13-15` says must stay in step.
4. Client: no change. `touchTask` already counts any typed row with the task id
   (`taskClocks.ts:55-63`).

Regression test, which fails today. Extend `services/agent-worker/src/activities/step.test.ts` (the
`runAgentStep` owner):

- Setup: fake timers; a fake model whose `generate` resolves only after 70 s; a capturing pool.
- Assert: at least one `INSERT INTO event_log.event` of type `step.alive` with `task_id` =
  `input.taskId` before `generate` resolves.
- Second case: a tool round whose dispatch resolves after 240 s; assert at least one row in every
  60 s window.
- Why it fails now: nothing is written during `budgetedCall` (`step.ts:306-324`) or a tool round.
  `keepAlive` writes only to the Temporal heartbeat backend (`checkpoint.ts:238-239`).

Design alternative for the orchestrator to weigh: keep the event log free of liveness rows. When
the timer fires, the client asks platform-api for the task's run state before showing the card.
That needs a new route and a liveness source; neither exists today (no task-status route found in
`services/platform-api/src`). The row approach costs about 3 rows per minute per running task in an
append-only table.

## 5. NOT VERIFIED

- Whether the user's cards stayed on screen or cleared, coordinator at 14:24:56 and the developer agent at
  14:27:12. This is the observation that settles H3.
- When the user looked. The cards prove only mount in 14:21 and a stall at or after 14:22:00.
- Whether the room was reloaded or reopened around 14:21. The R in 14:21 is inferred from the
  coordinator card Time plus `task.created` at 14:09:58. "Not a page load" rests on one traefik
  web-app WRR selection (14:16). A bfcache or service-worker load would leave no traefik line;
  neither was checked.
- The browser's clock and time zone (Time is browser-local).
- Browser-side WebSocket frames, connect and close times, and close codes. The platform-api and
  traefik logs cannot show them.
- That the coordinator card belongs to `<coordinator-task-id>`. The task id was given in the
  brief; I did not see the card's details.
- Which tool the developer agent ran for 240 s, and why it took 240 s. computer-runtime logged nothing
  identifying it.
- Background-tab timer throttling. It can delay a stall but not cause one early.
- Not re-opened this session; taken from the spike notes: `proto/platform/v1/model.proto:108`
  (unary Generate); `stream.ts:93-110,243-292` (replay and resync); `chatTypes.ts:325-346` and
  `chatState.ts:360-383` (action union); `EVENT_TYPES` in `packages/runtime-contracts/src/index.ts`;
  the full writer enumeration.
- The fix's test harness: `step-harness.ts` and `step.test.ts` were not read. The test shape is a
  proposal.
- Not examined: Traefik static config (idle timeouts); `useSelection` (what triggers a room
  open); the agent list load order in `ChatView`; event rows after 14:40.
