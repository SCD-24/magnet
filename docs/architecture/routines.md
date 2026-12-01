# Routines: scheduled and event-triggered agent runs

Status: accepted, implemented except the create/edit dialog (#173, planned). Tracks #44. Owner: Magnet Architect. Updated Oct 18, 2026.

## What a routine is
A routine is a **user-owned row** that tells one agent to run a prompt on a schedule (cron plus IANA timezone) or when an event arrives (an event filter). Routines are separate from the agent definition's `spec.triggers`. Editing a routine never redeploys the agent, and definition triggers keep working unchanged.

| Field | Notes |
|---|---|
| `name` | 1–80 characters |
| `prompt` | 1–8000 characters, used as the task goal |
| `kind` | `schedule` (needs `cron`) or `event` (needs `event_filter`, same shape as `EventSpec` in `services/task-scheduler/src/triggers.ts`) |
| `timezone` | IANA zone, default UTC |
| `enabled` | on/off without deleting |
| `overlap` | `skip` (default) or `allow` |
| `version` | optimistic concurrency for edits |

Storage: `scheduling.routine`, with RLS on `app.user_id`. Writes must target an agent the user owns. Migration `db/migrations/0029_routines.sql`, zod in `packages/api-contract/src/routines.ts`. Up to 20 routines per agent.

## Execution
- **We reuse the existing task-scheduler** (`services/task-scheduler`). It already has the cron and event loops, timezone support through `CRON_TZ=`, and one task per fire. We decided **not** to move to Temporal Schedules now: this scheduler is merged, tested and runs in one place. Temporal Schedules stays an option if fire volume outgrows polling. This replaces the "Temporal Schedules" line in the original #44 scope.
- **Sync:** the scheduler mirrors each enabled routine into a `scheduling."trigger"` row with `routine_id` (`sync.ts`), and removes it when the routine is disabled or deleted. Definition triggers (`routine_id IS NULL`) are untouched.
- **Fire:** each fire inserts `runtime.task` with `routine_id` and `goal = prompt`, appends `trigger.fired` (with `routineId`) and `task.created`, then starts the task workflow (`fire.ts`). Event routines receive the matching event as untrusted data.
- **Overlap:** with `skip`, a fire while an earlier run of the same routine is still queued or running creates no task. It appends `routine.run.skipped` with `reason: 'overlap'` instead (migration `0031_routine_scheduler.sql`).
- **Catch-up:** a missed fire runs once, with no backfill. This is the scheduler's existing rule.

## Audit
`trigger.fired`, `task.created` and `routine.run.skipped` (trust `system`, source `task-scheduler`) in the event log. Each run is a `runtime.task` row with `routine_id`.

## Limits on unattended runs
- **Caps** (`services/task-scheduler/src/fire.ts`, `config.ts`): `ROUTINE_MAX_RUNS_PER_DAY` (default 48) per routine and `USER_ROUTINE_MAX_RUNS_PER_DAY` (default 200) per user. When a cap is hit, the scheduler appends `routine.run.skipped` with `cap_routine` or `cap_user` and creates no task.
- **Resume:** an unattended run may resume a routine that is off only when an agent paused it. `scheduling.routine.paused_by` (`user` or `agent:<id>`, migration `0239`) is set by the update that switches the routine off (a routine a user creates off, and the user's PATCH, record `user`, an agent's pause records `agent:<id>`) and cleared when it is switched on. A routine with no recorded pauser (switched off by a plan follow-up function; `0239` backfills every routine already off to `user`, fail closed) counts as paused by the user. The store refuses the unattended resume with `paused_by_user`; a user's resume and an attended agent's resume are unchanged (#544).
- **Policy Guard:** routine tasks carry `unattended = true`.
  - The prompt is the task goal. Who wrote it travels with it: `scheduling.routine.prompt_author` (`user`, or `agent:<id>` when an agent created or edited it) is copied to the trigger row (`goal_author`) by the sync and to the task by the fire (`runtime.task.goal_author`, migration `0226`). The Guard trusts a routine task's goal as the user's intent only when that is `user`; otherwise the judge gets it as an unverified claimed goal. A routine task with no recorded author (fired before 0226, or by a trigger not yet re-synced) is untrusted too.
  - High-risk actions are blocked (`unattended_high_risk`, `services/policy-guard/src/eval/hard.rs`).
  - A signed-in browser read is blocked (`unattended_login_read`, `services/policy-guard/src/eval/builtin.rs`): `read_page` with `use_login`, and an `exec` or `run_job` whose `command` or `cwd` text names the browser profile (`chromium-profile`, `.config/chromium`, `.config/google-chrome`). The second is a text match, advisory only: the profile is still readable by the agent's uid, so a command that builds the path (a glob, a variable, an encoded string) is not caught (#860 F1).
  - Desktop input is blocked (`unattended_desktop_input`, `services/policy-guard/src/eval/hard.rs`): the computer tool's `click`, `type`, `key`, `scroll`, `set_value` and `move`, at any tool version, and no approval, switch or user rule lifts it. A browser a user signed in to earlier can still be open on the desktop, and these actions could submit, send or post in it with nobody to see (#860 F2). `screenshot`, `ui_tree` and `wait_for` are not blocked. Attended tasks are unchanged. A test fails when a new reversible computer action is neither held as input nor listed as allowed unattended. An `exec` or `run_job` whose `command` has the word `xdotool`, `ydotool`, `xte` or `wmctrl`, or a `--remote-debugging…` or `--auto-open-devtools…` flag, is blocked with the same reason. That second part is a text match, advisory only: a command that builds the name (a variable, an encoded string, a script written first) is not caught. The boundary that is still open is that the agent's uid can reach the signed-in browser session; it closes with a separate uid or a per-grant browser profile (#860 F1 and section 2).
  - Per-routine grant (contract only, #860 F3): `packages/runtime-contracts/src/routine-grant.ts` defines the grant of section 1 and a pure check `routineGrantCovers`. It covers `start_program`, `exec` and `run_job` alike, each entry naming its action, exact command text, mode (`none` or a hidden `display`), ports in 41000-48999, and for `exec` and `run_job` the exact `cwd` (none means the home folder) and `net` (none means no network), and for `exec` the exact `safe` (none means not a safe run). `exec` `timeout_s` (required, at most 600), `run_job` minutes and `keep_awake_minutes` must fit in `limits.wall_clock_s`. `exec_root` is never grantable and neither is the real desktop (`desktop: true`). A test over the computer seed (`packages/api-contract/src/routine-grant-seed.test.ts`) fails when a new computer action is not listed as grantable, never grantable or running no command. It expires within 30 days (`grant_not_yet_valid` before it starts, `grant_expired` after), is void when the routine's `spec_hash` changes, and lists exact hosts only. `spec_hash` is `routineSpecHash` in the same file: the lowercase hex SHA-256 of the UTF-8 bytes of the RFC 8785 (JCS) form of `{agent_id, kind, event_filter, prompt}` (the Action Hash's canonical form; no Unicode normalisation or trimming; a missing filter is `null`). The cron schedule, timezone and delivery are not in it. An exact command text pins the text, not the content of a file it runs, so grant self-contained commands; `ports`, `hosts` and the other `limits` are for the computer runtime and egress to enforce, not `routineGrantCovers`. Nothing writes, stores or enforces it yet: no table, no platform-api route, no Guard stage. Until those land, unattended `exec` and `run_job` stay as described above.
  - An unattended `exec` is fenced from the desktop's X server (#860, the "no `DISPLAY`/`XAUTHORITY`" step). The fence is advisory on the tcp transport: it removes the usual ways, it is not a wall. The Guard puts `una` in the action token it signs for the call (`services/policy-guard/src/api/action_token.rs`, from the same fact as the rest of this list: the proposal's `unattended` or the task's stored fact). The VM daemon reads it from the verified token, never from the arguments (`token::authorize`, `desktop/input.rs` `agent_input_as`), and the `exec` unit then has no `DISPLAY` and no `XAUTHORITY`, the run directory that holds the cookie and the X socket is `InaccessiblePaths`, the unit runs in its own PID namespace with a fresh `/proc` (the wrapper `run_job` uses: `unshare --pid --mount-proc`, then `setpriv` to the agent with no capabilities) so `/proc/<pid>/root` of the desktop's processes is not reachable, `SystemCallFilter=~@debug` bars `ptrace` and `process_vm_*`, and on the vsock transport `RestrictAddressFamilies` is `AF_INET AF_INET6` (no local socket, so a cookie copied earlier opens nothing). `run_job` already runs with no display and in its own namespace. On the tcp transport the only family is `AF_UNIX` and stays, so there the fence is the missing environment, the hidden run directory and the namespace. The fence is advisory on the tcp transport, where the unit keeps `AF_UNIX` and the agent's own uid: it stops an `exec` that does not look for a way round it, not one that does. Rollout order: the VM image with the daemon first, then the Guard. A VM daemon older than the Guard ignores `una` (`ActionClaims` has no `deny_unknown_fields`) and fences nothing, so a Guard that is rolled out first fails open. The daemon logs one line per `exec` (`exec unit starts`, with `unattended=true|false`); an unattended task whose `exec` shows no such line, or `unattended=false`, ran on an old daemon. Not yet verified on a real VM: the image test `an_unattended_exec_cannot_see_the_desktops_processes_or_ptrace_them` was not run. On vsock, `AF_UNIX` is not allowed in the unit, which can break a tool that uses a local socket (for example Node `child_process` IPC or Python `multiprocessing` with its default socket pair); those fail with `EAFNOSUPPORT` in an unattended `exec`. It is not a boundary against the signed-in browser itself: a Chromium started earlier with a debug port on loopback, or the agent's own profile files, are still reachable (#860 F1 residual, section 2). A token minted before `una` existed is attended.
  - `ask_user` is blocked (`unattended_ask_user`, same file): no user is there to answer, so the run would wait for nothing.
  - Actions that need approval create an approval that expires after 24 h (`UNATTENDED_APPROVAL_TTL_SECS`, `services/policy-guard/src/config.rs`). When it expires, the task fails with `approval_expired` instead of waiting forever.

## API (platform-api, `services/platform-api/src/routines.ts`)
| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/{id}/routines` | newest first, with `next_fire_at` |
| POST | `/v1/agents/{id}/routines` | 201, or 409 `routine_limit` |
| PATCH | `/v1/routines/{rid}` | `expected_version`; 409 on a stale version |
| DELETE | `/v1/routines/{rid}` | 204 |
| GET | `/v1/routines/{rid}/runs` | run history including skipped runs (migration `0035_routine_runs_read.sql`) |

Another user's agent or routine returns 404.

## Implementation
- Backend: #131, #132, #133, #134 and #135 are merged.
- Web UI (#171, PR #213): a Routines tab in the agent panel (`apps/web-app/src/routines/RoutinesSection.tsx`, client `apps/web-app/src/routinesApi.ts`) with the list, pause/resume, run history and delete. The old placeholder is switched off (`SHOW_ROUTINES_PLACEHOLDER = false` in `apps/web-app/src/chat/placeholderSections.ts`). Browser tests: `apps/web-app/e2e/routines.spec.ts`.
- End to end on real Postgres (#188, PR #214): CRUD → scheduler fire → run history, including caps under concurrency (`services/task-scheduler/src/routines.e2e.db.test.ts`, `routines.e2e.caps.db.test.ts` and `routines.e2e.lifecycle.db.test.ts`).
- **Planned:** the create and edit dialog with schedule presets and a plain-words preview (#173). Until it lands, routines are created through the API.

## Open questions
1. Spend budgets per routine in money. Cost accounting is built (ADR 0001, #175/#176). Per-agent budgets are planned in #216; per-routine budgets are not filed.
2. Whether to move to Temporal Schedules if fire volume grows.
