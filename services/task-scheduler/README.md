# task-scheduler

Syncs deployed agents' triggers from the Agent Registry into `scheduling."trigger"`, fires
cron triggers and event-filter matches, and starts the Temporal `taskWorkflow` for each fire.

A fire runs one tenant transaction: it appends `trigger.fired` (source `task-scheduler`,
trust `system`), inserts the `runtime.task` (`requested_by = 'scheduler'`, status `queued`)
and appends `task.created`; after commit it starts the workflow (thread id = trigger id).
If the start fails the task stays queued and the sweep restarts it.

A fire caused by an event whose `event_log.event.trust` is `untrusted` starts a tainted task:
`runtime.task.inherited_taint = {web}` (the label the Policy Guard knows) and the workflow input
carries `taint: ['web']`. Fires from `user` or `system` events and cron fires are untainted
(`{}`, no `taint` in the input). The sweep restart reads the taint from the task row, so a
restarted task keeps it.

While an account is suspended, no new schedule or event-trigger run starts for its agents; they
resume on restore. Runs already in flight finish.

## Routines

Enabled `scheduling.routine` rows (schedule or event) are synced into `scheduling."trigger"`
(`routine_id` set, `definition_version` 0): a schedule routine becomes
`CRON_TZ=<timezone> <cron>`, an event routine its event filter; the prompt is the goal. Rows of
disabled, deleted or unusable routines are deleted on the next sync; definition triggers
(`routine_id IS NULL`) are never touched by the routine pass, nor routine rows by the
definition reconcile. A fired routine's `runtime.task.routine_id` and `trigger.fired`
`routineId` are set. Overlap policy `skip`: while the routine's previous task is `queued` or
`running` a fire creates no task and appends `routine.run.skipped`
(`{routineId, reason: 'overlap'}`, trust `system`, source `task-scheduler`; event routines also
carry `matchedEventId` so a replayed event is skipped once). Migration
`0031_routine_scheduler.sql` allows that event type for `scheduler_service`.
Routine tasks are stamped `definition_version` 0; agent-runtime pins each to the agent's active
definition version at task start (`services/agent-runtime/src/routine-pin.ts`).

A routine whose `ends_at` is set and not in the future is treated like a disabled one: the sync
drops its trigger and creates none, and a fire that still reaches the gate creates no task and
appends `routine.run.skipped` with `reason: 'ended'`. The scheduler only reads the row (it has
no UPDATE on `scheduling.routine`): `enabled` and `ends_at` are never changed. A NULL `ends_at`
means the routine never ends.

## Loops

- **sync** (`TRIGGER_SYNC_INTERVAL_MS`): syncs routines (above), then pages `AgentAdmin.ListTriggerSources`, replaces an
  agent's rows when the definition version or trigger set changed, deletes rows of agents the
  registry no longer returns (only after a complete pass). Then runs the **start sweep**.
- **cron** (`CRON_TICK_MS`): fires due schedule triggers. `next_fire_at` is claimed
  optimistically; missed fires fire once (no catch-up). Schedules accept an optional
  `CRON_TZ=<IANA zone> ` prefix, UTC by default.
- **events** (`EVENT_POLL_MS`): reads `event_log.event` from the cursor
  `task-scheduler-events` and fires matching event triggers (type, optional source, `match`
  keys strictly equal). Each run re-reads from 10 s before the cursor and saves the cursor once per batch at
  the last handled event (also when a later fire fails); a run that handled nothing past the
  cursor writes nothing. Firing is idempotent per matched event, so a crash mid-batch only re-handles
  that batch. The loop polls; it does not LISTEN. Platform events and events from `task-scheduler` never fire triggers.
  The event is passed to the task as untrusted data; an `untrusted`-trust event also taints the
  task (see above). The cursor read runs without a tenant context, where row-level security
  lets `scheduler_service` see only `trigger.fired` and event types that are not platform-internal
  (migration `0110_narrow_event_read.sql`); `policy.*` types are never visible to it.

## Environment

| Variable                                         | Default | Purpose                                                              |
| ------------------------------------------------ | ------- | -------------------------------------------------------------------- |
| `PORT`                                           | 4050    | health server                                                        |
| `LOG_LEVEL`                                      | info    |                                                                      |
| `DATABASE_URL`                                   | -       | Postgres (role below); required in production                        |
| `REGISTRY_URL`                                   | -       | Agent Registry gRPC (https when mTLS is set); required in production |
| `TEMPORAL_ADDRESS`                               | -       | Temporal frontend; required in production                            |
| `TEMPORAL_NAMESPACE`                             | default |                                                                      |
| `GRPC_TLS_CERT` / `GRPC_TLS_KEY` / `GRPC_TLS_CA` | -       | mTLS material for the registry client; set together                  |
| `TRIGGER_SYNC_INTERVAL_MS`                       | 60000   |                                                                      |
| `CRON_TICK_MS`                                   | 15000   |                                                                      |
| `EVENT_POLL_MS`                                  | 5000    |                                                                      |
| `START_SWEEP_GRACE_MS`                           | 120000  | age before a queued scheduler task is restarted                      |
| `ROUTINE_MAX_RUNS_PER_DAY`                       | 48      | max runs of one routine per rolling 24h (else `cap_routine` skip)    |
| `USER_ROUTINE_MAX_RUNS_PER_DAY`                  | 200     | max routine runs per user per rolling 24h (else `cap_user` skip)     |

Without `DATABASE_URL` (or the registry/Temporal settings) only the health server runs; in
production a missing `DATABASE_URL` is an error.

## Database role

`scheduler_service` (dev login `magnet_task_scheduler`, migration `0016_task_scheduler.sql`).

## Caller identity

The registry client presents the SPIFFE id `task-scheduler` (the certificate SAN
`spiffe://magnet.local/task-scheduler`), the only caller allowed on `ListTriggerSources`.

## Non-goals

Proactive scans and budgets; polling external services; webhook endpoints (event-ingestion);
LISTEN/NOTIFY wake-ups (the scheduler polls).
