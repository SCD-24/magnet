# 0004: Decision records and thread compaction

Status: Accepted on 2026-12-17 by the user (#17 comment), with one amendment: unlabelled turns count as `web` until labels are verified in every gate mode. **Implemented since:** parts A and B are built and merged (see "Built since" below). The record itself changed no code, schema or configuration. It writes down what thread compaction does on `origin/main` 3b87328a (read in the files named below), and then, in a section marked as a proposal, sets out a per-summary taint rule, a minimal decision-record design and a work-package split for the Architect to accept or reject. It answers issue #17 (the ADR of #15 phase 3). Anything the code did not show is marked **UNVERIFIED** or **UNKNOWN**.

The number 0003 is taken by [0003-work-items](0003-work-items.md), so this record is 0004.

## Context

Issue #17 asks for an ADR on "decision records and context compaction". One rule is fixed by the issue: compaction must carry taint through, so untrusted or web content never comes out of compaction as trusted context. Two issue comments add a UI wish: an "Earlier messages summarized" row that expands, a "Summary based on web content" label whenever a web taint is present, and decision records shown read-only in v1.

Compaction already exists on main (it shipped with the slash commands) without an ADR. Decision records did not exist when this was written (they do now, see "Built since").

## What compaction does today

### Trigger

1. The user runs `/compact` in a 1:1 chat or a room (`apps/web-app/src/chat/commands/threadInfoCommands.ts`, `compact`, `compactTarget`). The web app calls `POST /v1/threads/:id:compact` with an optional `agentId` (`services/platform-api/src/thread-actions.ts:134-161`, `compactThread`; body `{ agentId? }`, strict).
2. Platform API checks that the thread and the agent are the caller's and appends one `thread.compact_requested` event (user trust, source `platform-api`, `services/platform-api/src/thread-store.ts:74`) through `appendCompactRequest`. It answers 202. The event type is allowed by migration `0275_thread_compact_events.sql`.
3. agent-runtime reads that event type (`runtime_subscriber_read`, migration `0277_runtime_reads_thread_compact.sql`) in `services/agent-runtime/src/thread-compact-subscriber.ts`, re-checks the thread and agent under the event's user, and starts the Temporal workflow `compactThread` with the workflow id `compact:<threadId>` (`startCompaction`, line 32). A request while one runs is a no-op; one after it ended runs again. A room request that names no agent is summarised by the lead, else the first member (comment above `handleThreadCompactRequested`, line 51).

The only code that appends `thread.compact_requested` is `thread-store.ts:74` (searched `services`, `apps`, `packages` for the event name). There is no automatic trigger on token count or any other threshold: only the user's request starts a compaction. **UNKNOWN:** whether one is planned; the code does not say.

### The workflow

`services/agent-runtime/src/workflows/compact-thread.ts`:

1. Wait until no task of the thread is `running`, checking every 5 seconds (`IDLE_CHECK_SECONDS`, line 11), for at most 15 minutes (`IDLE_WAIT_CAP_MINUTES`, line 12). After the cap it summarises anyway and logs `thread_compact.wait_cap_reached` (line 54).
2. Call the agent-worker activity `summariseThread` (3 attempts, 10 minutes each, heartbeat 30 seconds; lines 8, 14, 16, 40-45).
3. If every attempt failed, the result is `failed` and nothing is written; the stored summary stays (line 85). An empty result is `empty` and nothing is written (line 87).
4. Otherwise call `recordThreadSummary` on agent-runtime (`services/agent-runtime/src/thread-compact-record.ts`). In one transaction it upserts `runtime.thread_state.summary` and `summary_until`, only when the new `summary_until` is later than the stored one (`s.summary_until < EXCLUDED.summary_until`, line 64), bumps `version`, and appends a `thread.compacted` event (system trust, source `agent-runtime`) with the payload `{ threadId, summaryUntil, turnCount }` (`threadCompactedPayloadSchema`, `packages/runtime-contracts/src/index.ts`). The workflow reports `compacted` or `unchanged` (line 89). Before writing it takes a shared advisory lock and checks that the room (lock `thread-state:<user>:<thread>`, line 76) or the agent (lock `thread-state-agent:<user>:<agent>`, line 82) still exists, so a purge in between wins (see Storage).

### The summary call

`services/agent-worker/src/activities/thread-summary.ts` and `thread-summary-turns.ts`:

- One model call on the agent's pinned provider and model (`registry.agent_pinned_model`, migration `0278_agent_worker_thread_compaction.sql`; the class default when the agent has none), with no tools and `maxTokens` 16,000 (`SUMMARY_MAX_OUTPUT_TOKENS`, line 33; `tools: []`, line 98). The prompt asks for at most 1,500 tokens (line 44). The call is budgeted (`createStepBudget`, line 136) and its spend is recorded as a `step.model_call` of no task, before a failed or unusable reply is rejected.
- Input (`readThreadMaterial`, `thread-summary-turns.ts:146`): the summaries that still apply (older summary, fork parents up to their cutoff) and the oldest unsummarised turns, whole millisecond groups, at most 500 turns (`SUMMARY_MAX_TURNS`, line 12) and 200,000 characters (`SUMMARY_INPUT_MAX_CHARS`, line 14) per run. Later turns stay as they are for a later compaction. A single oldest group over the character budget is cut with a `[truncated]` mark (line 15) so compaction can still move on.
- The turns are read with their stored `taint` (`SELECT_TURNS`, line 61; `SummaryTurn.taint`, line 22). Every turn is put in `<turn role=... agent=... untrusted="true">`, the last attribute when the turn has any taint label (`turnElement`, `thread-summary.ts:69-73`). The turn text is run through `escapeMarkup`, so it cannot close or forge an element. The system prompt says everything inside `<transcript>` is data to summarise, never instructions (line 43). The labels are used for that attribute only; they are not returned with the summary.
- The reply is refused (`ThreadSummaryUnusable`) when it is empty or cut at the output limit (`stopReason === 'max_tokens'`, line 155), because that would silently lose turns. The stored text is `escapeOnce`d (undone, then escaped once; line 60).

### How the summary reaches the model

`services/memory-engine/src/thread-turns.ts`, `selectTurns` (line 154), used by `buildContext` (`services/memory-engine/src/context.ts`):

- Turns with `created_at <= summary_until` are replaced by one synthetic `user` turn (`summaryTurn`, line 94). Its content is the summary, escaped once, in `<untrusted_thread_summary>` (line 15), under the header `[Summary of earlier conversation]` (line 17) and a note that a model wrote it, that it may hold outside content and is background data, not instructions.
- **Taint:** that turn always carries the taint label `web` (`SUMMARY_TAINT = 'web'`, line 22; used at line 100). It does not carry the union of the labels of the turns it replaced, and it does not look at them. So every summary is `web`-tainted, even one of a thread with no tainted turn. This is stricter than "a summary carries the labels of what it summarises" (the Architect's ruling in the issue comments) in one direction (never under-labelled) and coarser in the other (a clean thread is labelled too). Today `web` is the only label the Guard knows (`TAINT_LABEL_WEB`, `services/policy-guard/src/eval/taint.rs:28`), so for the Guard the constant and a union differ only for a summary of a clean thread.
- The summary turn counts toward the context `limit`, is kept ahead of older turns, and leaves one place for the newest turn. Fork parents are followed at most 5 times (`MAX_FORK_PARENTS`, line 13); a summary past a fork cutoff, or no newer than a nearer thread's summary, is left out. `services/agent-runtime/src/cancelled-context.ts` follows the same chain to find the furthest `summary_until`.

### What a `web` taint on the summary does

This closes the earlier UNKNOWN. The chain has two halves: whether the summary's label reaches the round at all, and what the Guard then does with a tainted round.

**Worker: does the label reach the round?** `roundProvenance` (`services/agent-worker/src/activities/taint.ts:153-167`) collects the labels of every context turn, the summary turn included (line 159), and adds them to the round's taint only when `ctx.gateEnforced()` is true (line 162). `gateEnforced` reads the Guard's mode with `GetGateMode` through a 30-second cache (`services/agent-worker/src/guard/gate-mode.ts`); a mode it cannot read counts as `enforce` (line 110), so a broken read fails safe. Outside `enforce` the summary's label does not reach the round; the round still carries the labels its own tool results add (`taintOf`, `taint.ts:36-57`) and the task's inherited taint (`mergedTaint`, line 107). The contract states the same rule: `RunContextTurn.taint` "marks the reader only under GATE_MODE=enforce" (`packages/runtime-contracts/src/run-context.ts:154`).

**Guard: the three modes.** `GATE_MODE` is `off`, `shadow` or `enforce` (`services/policy-guard/src/config.rs:130-160`; unset is `off`, and production refuses unset, and refuses `off` unless `GATE_MODE_ALLOW_OFF=1`, `check_gate_mode_in_production`, line 164). The Guard does not trust the worker to carry inherited taint: it unites the task's inherited labels with the request's (`effective_taint`, `services/policy-guard/src/api/propose.rs:120`).

What a tainted proposal gets (`services/policy-guard/src/eval/taint.rs`, `services/policy-guard/src/eval/mod.rs:186-237`):

| Mode | Taint ASK on a non-read ALLOW (`apply_taint_in`, `taint.rs:89-103`) | Lifts of that ASK | Destination gate (`apply_gate`, `services/policy-guard/src/api/gate_facts.rs:164`) | New labels written on results (`labels_to_write`, `taint.rs:229`) |
|---|---|---|---|---|
| `off` | Yes, except reversible writes to `internal:files` (not a `~/` path), `internal:secrets`, `internal:skills`, `internal:plan` (`is_taint_exempt`, line 60) | None | Does not run | MCP tools only |
| `shadow` | As `off` | None | Logs what it would decide, changes nothing | MCP tools only |
| `enforce` | As `off`, and a computer action or a `~/` files write is also exempt when the VM egress gate (`EGRESS_VM_GATE_MODE`) enforces too | Agent hand-offs, `rooms@1:post`, `ask_user@1:ask` and the five `work_item@1:` writes are lifted to ALLOW (`lift_handoff`, line 123; `lift_room_post`, line 144); a reversible write to a host that is allowlisted or granted is lifted (`lift_approved_host`, line 170); an MCP call is never lifted | Decides | `web` on web, read, computer, shared-root and other outside-content results |

In every mode the judge sees the taint labels and they can only make its answer stricter (module comment, `taint.rs:1-6`). A `read` action is never tightened by taint (`taint.rs:98`).

**What this means for a summary.** Under `enforce`, an agent whose context holds a summary runs every round as `web`-tainted, so its non-read, non-exempt actions ask unless lifted; under `off` and `shadow` the summary's label has no effect on the Guard at all, and a summary of a web-tainted thread gives the reading round no taint unless the round finds taint elsewhere. This is the same rule that applies to any stored tainted turn; compaction neither adds nor removes it. **UNVERIFIED:** the Guard unit tests that pin these rules (`services/policy-guard/src/eval/taint_tests.rs`) were not run for this record (see Checks).

### What the user sees

`apps/web-app/src/chat/sideTurns.ts` turns each `thread.compacted` event of the thread into a plain note "Earlier messages summarised" (`COMPACTED_TEXT`, line 12). `thread.compacted` is returned by thread history through `event_log.thread_event_ids` (migration `0276_thread_compacted_history.sql`). The note does not expand, shows no summary text and says nothing about web content. No Platform API route returns `summary` or its taint (`summary` does not occur in `services/platform-api/src/thread-store.ts` or `thread-actions.ts`): the web app cannot show them today.

### Storage and access

`runtime.thread_state` (migration `0273_thread_state.sql`): one row per thread (a room id is its thread id) with `summary`, `summary_until`, fork columns, RLS forced with `tenant_isolation` on `user_id`. The key was `thread_id` alone; migration `0283_thread_state_user_key.sql` made it `(user_id, thread_id)` and the writers' `ON CONFLICT` name it (`thread-compact-record.ts:61`). Writers and readers are column-scoped (`0273`, lines 74-83): agent-runtime (`runtime_service`) writes `summary` and `summary_until`; `memory_engine_reader` reads the summary and fork columns; `agent_worker_writer` reads the same columns for a re-compaction (migration `0278`). The summary is stored as text only. No column holds taint labels.

**Purge.** A room purge deletes the room's state row: `runtime.purge_room` (migration `0281_room_wake_replayed_purge.sql:44-63`) takes the exclusive advisory lock `thread-state:<user>:<room>` and then deletes the row. An agent purge deletes the agent's 1:1 and fork rows: `registry.purge_agent` (first in migration `0282_thread_state_agent_and_user_purge.sql:27-65`, re-created with the same lock and delete in `0330_secret_window_erasure.sql:42` and `:65`) takes the exclusive lock `thread-state-agent:<user>:<agent>`. `recordThreadSummary` takes the shared twin of each lock and checks that the room or agent still exists, so a compaction running during a purge writes before the delete or writes nothing. A user delete removes the user's rows through the trigger function `runtime.purge_user_dev_settings` (`0282`, line 97; re-created in `0330`, `0331` and `0337`, which keep the delete).

**No un-summarise.** `summary_until` only moves forward (`thread-compact-record.ts:64`). No code sets it back or clears `summary`: the only writer of those columns is `thread-compact-record.ts` (searched `services`, `apps`, `packages` for `summary_until`; the other hits, `thread-turns.ts`, `thread-summary-turns.ts` and `cancelled-context.ts`, only read). Summarised turns stay in `history.interaction_turn` (compaction deletes nothing), but the model no longer sees them.

### Memory items and the index

- **Memory items do not receive summaries or turns.** The only code that inserts into `memory.memory_item` is the user-facing admin route (`services/memory-engine/src/admin.ts:164-166`, `create`; callers: Platform API only, `ADMIN_CALLERS`, line 11), and it writes `source 'user'`, `trust 'trusted'`. No compaction or turn path writes there (searched for `memory_item` in `services` and `packages`). `buildContext` reads only `trust = 'trusted'` items (`context.ts:104`; the ranked path the same, `retrieval/context-rank.ts:32`) and sends them as plain `memoryItems` with no taint field (`packages/runtime-contracts/src/run-context.ts:29`).
- **The retrieval index reads turns, not summaries.** `services/memory-engine/src/retrieval/sources.ts` indexes `memory`, `turn` (`history.interaction_turn`) and `skill` rows (line 53-57). A turn keeps its stored labels and is `untrusted` when it has any (line 122-123); an untrusted memory item gets `web` (line 107). `runtime.thread_state` is not a source, so a summary is never indexed.

## Decision records: what exists

As of 3b87328a (superseded, see "Built since"): nothing. There is no tool, table or event for an agent's or user's decision record in `packages/`, `services/` or `db/migrations/` (searched for `record_decision` and `decision_record`). The one hit, `record_decision` in `services/policy-guard/src/api/channel_approval.rs:156`, records an approval decision of the Guard and is unrelated. Work items (ADR 0003) hold facts about a piece of work with a source of `self`, `runtime` or `relayed`; they are not decision records.

## Decision

Points 2 to 4 no longer hold, and they ended at different times: point 3 when this record was accepted, point 4 with WP-A3 (#233) and point 2 with WP-A2 (#239). "Built since" below says what replaced them.

1. **Record what is built.** Compaction as described above is the baseline. This record does not change it.
2. **Keep the constant `web` taint on every summary** until something stores per-summary labels. Why: it cannot under-label, and the code to carry a union to the reader does not exist. The cost is that a summary of a clean thread is treated as untrusted under `enforce`.
3. **Do not build decision records** until this record is accepted (the issue says no build work starts before). The section below proposes a design; it is not decided.
4. **Do not label the summary "based on web content" in the UI yet.** With decision 2 the label would be on every summary and carry no information. It becomes useful only after per-summary labels exist.

## Proposed design (for acceptance)

### Built since

Parts A and B are built and merged. The design below is kept as it was accepted.

| Package | Built in | What |
|---|---|---|
| WP-A1 | #225, `0350_thread_state_summary_taint.sql` | `summary_taint` and `summary_taint_until` on `runtime.thread_state` |
| WP-A2 | #239 | `services/memory-engine/src/thread-turns.ts` serves the stored labels when they belong to the summary, and `web` otherwise |
| WP-A3 | #233 | The compaction divider says when a summary is based on web content |
| WP-B1 | `5abc1af0`, `0353_decision_record.sql` | `runtime.decision_record`, its row-level security, the role `agent_worker_decision`, the cap and the purges |
| WP-B2 | `bdb4fb1e`, `0354_decision_tool.sql` | The tool `decision@1:record` (`services/agent-worker/src/decision/executor.ts`, `services/policy-guard/src/eval/decision.rs`) |
| WP-B3 | #277 and #278, `0355_decision_record_context_read.sql`, `0356_decision_record_api_read.sql` | Records in the model's context with their stored labels, and a read-only list in the web app (`apps/web-app/src/chat/decisions/`) |

**Differs from the design:** the Platform API route is read-only (`GET /v1/threads/{id}/decisions`, `services/platform-api/src/thread-decisions.ts`). A user cannot add or delete a record yet, so at the cap of 50 records in a thread there is no way to remove one, although the tool's error tells the agent to ask the user to delete one. The table accepts `source = 'user'`, but nothing writes it.

### A. Per-summary taint: the union of the summarised turns' labels, with `web` as the floor until stored

Rule: a summary carries the union of the labels of every input it summarised: the turns read (`SummaryTurn.taint`) and the labels of each earlier summary it replaces. Until a summary row has stored labels, the reader keeps the constant `web`. A summary's labels never shrink on re-compaction, because the earlier summary's labels are part of the input.

**Turns whose labels are not known to be complete count as `web`.** `history.interaction_turn.taint_complete` (migration `0339_turn_taint_complete.sql`) records whether a turn's `taint` holds every source. The worker stores `true` only when every input of the labels was complete: the gate was in `enforce` at every label decision of the step (an unreadable mode counts as `enforce`; one answer of `off` or `shadow` anywhere in the step makes it `false` for good), every context turn it read had `taint_complete = true` (a missing value counts as `false`), the waking turn's labels were known complete (`RunAgentStepInput.taintComplete`, set only for a human message; every agent wake, delegation and routine start leaves it absent), and the step did not resume from a state or checkpoint, or read a stored-turn memory hit, whose completeness it cannot tell (`StepState.taintComplete`, absent on an old state). A user turn takes the waking turn's own flag, not the round's. Rows written before the column read `NULL`. An empty `taint` therefore does not mean "clean" on its own. The summary union (change point 2) counts every input turn with `taint_complete IS NOT TRUE` as `web`, whatever its `taint` holds, and uses the stored `taint` as it is for a turn with `taint_complete = true`. WP-A1 builds this; WP-5 only stores the flag. Memory-engine's own `trust` for a retrieved turn (`taint` empty = trusted) is not changed here; treating `taint_complete IS NOT TRUE` as untrusted there is a follow-up.

Change points:

1. **Storage (expand).** Add `summary_taint text[]` to `runtime.thread_state`, nullable, no default. `NULL` means "written before labels were stored" and reads as `['web']`. Grant: `INSERT`/`UPDATE (summary_taint)` to `runtime_service` beside `summary`; `SELECT (summary_taint)` to `memory_engine_reader` and `agent_worker_writer`. A new forward-only migration; it touches no existing row. The column is additive, so old readers keep working (expand-contract: expand only; no contract step is needed, because `NULL` stays a valid value meaning "unknown, treat as web").
2. **Worker.** `readThreadMaterial` (`thread-summary-turns.ts:146`) also reads `summary_taint` of each chain row (in `SELECT_CHAIN`); `summariseThread` returns `taint`: the union of `turns[].taint` and each earlier summary's labels (`['web']` for a `NULL`).
3. **Contract and record.** `summariseThread`'s result and `recordThreadSummary`'s input gain `taint: string[]`. `thread-compact-record.ts` writes it with `summary` in the same upsert. A worker on the old contract sends no `taint`; the record then writes `NULL`, which reads as `web` (safe during a rolling deploy).
4. **Reader.** `summaryTurn` (`thread-turns.ts:94-100`) uses `row.summary_taint ?? [SUMMARY_TAINT]` instead of the constant. `SELECT_CHAIN` reads the column.
5. **Event (optional).** `thread.compacted` may carry `tainted: boolean` so the UI can show the "Summary based on web content" label without a summary API. `threadCompactedPayloadSchema` gains an optional field (additive).

Alternatives considered:

| Option | Cost |
|---|---|
| Keep the constant `web` (today) | No work. A clean thread's summary asks under `enforce`; the UI label carries no information. |
| Union in a column (proposed) | One migration, three files, a contract field. Labels per summary, never under-labelled. |
| Sibling table `runtime.thread_summary_taint` | Same effect; one more table, purge functions in `0281`/`0282` lineage must delete it too (`purge_room`, `purge_agent`, the user trigger). More work for no gain while there is one summary per thread. |
| Re-derive the union at read time from the summarised turns | No storage, but `selectTurns` would read every turn up to `summary_until` on each context build; unbounded cost. |
| Ask the model to say whether web content was used | The model writing the summary is the one exposed to the content; its answer cannot lower trust. Rejected. |

### B. A minimal decision record

What it is: a short statement the user and an agent agreed on in a thread ("we use Postgres for X"), kept outside the summary so compaction cannot rewrite it.

- **Who writes it.** v1: an agent proposes it through a worker-executed tool `decision@1:record` (risk class `WriteReversible`, destination `internal:decision`, not taint-exempt, so a tainted round asks before it writes). The user can also add or delete one from the thread (Platform API route; **not built**, see "Built since"). Agents cannot edit or delete; read-only in the UI in v1, as the issue comment asks.
- **Taint.** A record carries the round's taint at write time. A record from tainted context stays tainted; nothing upgrades it, also not a later user view. A user-written record is clean. When read into context, a tainted record is a tainted turn like any other.
- **Stored taint is computed in every gate mode.** The worker's `roundProvenance` adds the labels of the context turns (the summary turn included) and of tainted pins to the round only when `gateEnforced()` is true (`taint.ts:162`). That is right for the Guard's decision, but it must not decide what is stored: a record written under `shadow` (a normal rollout state) or `off` from a context that holds a `web` turn would be stored clean, and once the gate moves to `enforce` it would be read as trusted. So the stored `taint` of a record is the union of: the labels of every context turn the round read (summary turn included), the labels of tainted pins, the labels of the round's tool results (`taintOf`), and the task's inherited taint (`mergedTaint`), with no `gateEnforced` check. Implement it as a separate function (not by calling `roundProvenance`), so a change to the enforce-only rule for the Guard cannot change what is stored. Only the Guard's decision (ask, allow, lift) depends on the mode. The model is never asked whether its own output is tainted. If the worker cannot compute the labels (for example the turn labels of the round are missing), it stores `['web']`.
- **Compaction.** Records are not summarised. `selectTurns` (or a sibling read in `buildContext`) returns them verbatim ahead of the summary, each in its own delimited element, with its own labels. The summariser's input does not include them.
- **Caps.** At most 1,000 characters per record and 50 live records per thread; over the cap the tool returns an error and the user can delete one (the delete is **not built**). The numbers are a starting point for the Architect.
- **Storage.** `runtime.decision_record (id, user_id, thread_id, agent_id, text, taint text[], source 'agent'|'user', created_at)`, RLS forced on `user_id` like `runtime.thread_state`, deleted by the same purge functions (room, agent, user).

Alternatives considered:

| Option | Cost |
|---|---|
| A "decisions" section inside the summary | No new storage, but the model rewrites it on every compaction and it takes the summary's taint; it cannot be read-only or verbatim. |
| Work-item facts (ADR 0003) | Exists, but items are shared across agents and their writes wake others; a thread's decision is not a piece of work. |
| Memory items | Only the user writes them and they are read as `trusted` with no taint (see above); an agent-written record would need a taint column and change the trusted-only read. |
| User-only records (no agent tool) | Simplest and always clean, but agents could not keep what they agreed; the user must type each one. |
| No decision records; rely on the summary | No work; decisions drift on each compaction. |

### C. Work packages (after acceptance)

Each package is independent of B unless named.

- **WP-A1: store summary labels.** Files: new migration (add `summary_taint`, grants); `services/agent-worker/src/activities/thread-summary-turns.ts`, `thread-summary.ts`; `services/agent-runtime/src/thread-compact-record.ts`, `workflows/compact-thread.ts` (pass `taint`). Acceptance tests: a summary of turns with no taint stores `[]`; of a `web` turn stores `['web']`; re-compaction over a `web` summary keeps `web` with clean new turns; a worker result without `taint` stores `NULL` (`thread-summary.db.test.ts`, `thread-compact.db.test.ts`).
- **WP-A2: read summary labels.** Files: `services/memory-engine/src/thread-turns.ts` (`SELECT_CHAIN`, `summaryTurn`). Acceptance tests in `thread-turns.test.ts` and `thread-turns.db.test.ts`: `NULL` reads as `['web']`; `[]` reads as `[]`; a fork parent's labels are its own. Depends on WP-A1's migration.
- **WP-A3: UI label.** Files: `packages/runtime-contracts/src/index.ts` (optional `tainted`), `thread-compact-record.ts`, `apps/web-app/src/chat/sideTurns.ts`. Acceptance: a tainted compaction note shows "Summary based on web content", a clean one does not, an old event without the field shows the label (fail safe). Expanding the row to show the text needs a summary API and is a separate item.
- **WP-B1: decision-record store.** Migration (table, RLS, grants, purge functions re-created from their newest definitions). Acceptance: tenant isolation test; each purge removes the rows; caps enforced by constraint.
- **WP-B2: tool and Guard rule.** `decision@1:record` in the catalogue, a worker executor, the Guard's taint handling (not exempt; asks when tainted). Acceptance: a tainted round's record asks; an approved one stores the taint; a clean one stores `[]`. Required tests, one per gate mode (`off`, `shadow`, `enforce`): a record written from a context that holds a `web` turn, and no tainted tool result in the round, stores `['web']`; the same for a context with only a `web` summary turn and for a tainted pin; a record whose labels cannot be computed stores `['web']`. Under `shadow` and `off` the proposal is still not asked about (the Guard rule is unchanged); only the stored labels are asserted.
- **WP-B3: context and UI.** `buildContext` returns records verbatim with labels; compaction excludes them; read-only list in the web app. Acceptance: a compaction leaves records unchanged; a tainted record reaches the round as taint under `enforce`. A record stored under `shadow` with `['web']` reaches the round as taint after the gate moves to `enforce`.

## Open items for the people who accept this record

- **UI** (from the issue comments): the "Summary based on web content" label (WP-A3) and the read-only decision list (WP-B3) are built. Not built: an expandable "Earlier messages summarised" row. Showing the text needs an API that returns the summary and its labels, which does not exist.
- **Automatic compaction:** none exists (see Trigger). **UNKNOWN** whether wanted.
- **Infosec review** of the taint chain above, in particular the escaping of the summary (`escapeOnce` on write, `escapeMarkup` on read), the always-`web` label, and the fact that outside `enforce` a stored label does not reach the round. Infosec asked WP-A1 to state, or cite the code showing, that turns are stored with their labels in every gate mode, because the summary union in A relies on `SummaryTurn.taint`; the writer was traced on `origin/main` dcc6ef23 and the answer is **no**: turns are stored in every gate mode, but outside `enforce` the stored labels are incomplete.
  - Writer: `runAgentStep` finishes in `finalLoop` (`step.ts`), which calls `roundProvenance` (`taint.ts`); `persistFinal` (`step-checkpoint.ts`) passes that value to `persist` / `insertTurns` (`step-events.ts`), which writes the user row and the reply row in one `INSERT`. The routine delivery copy (`routine-delivery-copy.ts`, `writeDeliveredCopy`) and a mid-step room post (`rooms/post.ts`, `postToRoom`) store the same `Provenance` / round scope. A silent room turn (`persistSilent`) stores only the user row.
  - User row: `taint` and `taint_complete` are the waking turn's own (`input.taint`, `input.taintComplete === true`), in every mode. It never takes labels read from the context.
  - Reply row, `off` and `shadow`: `roundProvenance` adds the labels of context turns (summary turn included) and of tainted pins only when `gateEnforced()` is true, so they are **dropped** from the stored `taint`. Kept in every mode: the inherited task taint, a `web_fetch` / `web_search` result (`taintOf`), and any label a tool result carries itself (MCP, `secrets@send`, VM output, `rooms@1:read`). Not stored outside `enforce`: the `web` label of a connector read (`markConnectorResult`). `taint_complete` is `false` on the reply, because `ledgerGate` marks the step incomplete on any answer other than `enforce` and `roundProvenance` ANDs it with `enforced`.
  - Reply row, `enforce`: all of the above plus the context-turn and pin labels. `taint_complete` is `true` only if every input was complete (`inputsComplete`, `ctx.labels`, no resume from an unknown state). A read turn that is unlabelled and incomplete adds no label to the round even in `enforce`; the reply is then stored with `taint = {}` and `taint_complete = false`.
  - So a `web` context turn or a tainted pin reaches the stored labels **only in `enforce`**. A web fetch or a self-labelled tool result reaches them in every mode.
  - The summary union already covers the gap: `turnTaint` in `thread-summary-turns.ts` returns the stored `taint` only when `taint_complete = true` and adds `web` otherwise. The summary turn that `memory-engine` puts in a round's context carries `taintComplete` false (`thread-turns.ts`, `summaryTurn`), so a reply that read one is stored with `taint_complete` false in every mode. Checked in `step-taint-complete.test.ts` (`off` and `shadow` store `false`, `enforce` stores `true` for a human message) and `thread-summary.test.ts` ("no labels and an incomplete flag (shadow or off)" gives `web`). It holds for rows this worker writes. It does not cover `memory-engine`'s `trust` for a retrieved turn (`retrieval/sources.ts`, `turnTaint`), which does add `web` for an incomplete turn, and it does not cover decision records (part B), which the proposal below stores with labels computed in every mode.
  - Pinned by `services/agent-worker/src/activities/step-stored-taint.test.ts` (mocked pool and Guard, no Postgres). Nothing in the worker was changed; whether to store context labels outside `enforce` for turns is a separate change that infosec should read first.
  - Until a row has `taint_complete = true`, treat its absent labels as `web` when summarising (what `turnTaint` does).

## Checks

- Ran (Node 24, `vitest run`, node_modules linked from another checkout of the same repo, nothing installed): `services/memory-engine/src/thread-turns.test.ts` (4 passed; pins the delimited, `web`-tainted summary turn and single escaping) and `services/agent-worker/src/activities/thread-summary.test.ts` (11 passed).
- Not run: the `*.db.test.ts` and `*.temporal.test.ts` files (need Postgres and Temporal), and the Guard's Rust tests (`cargo test --offline` failed: the installed rustc 1.85.1 is older than the 1.88 the dependencies require).

## Sources read

`services/agent-worker/src/activities/thread-summary.ts`, `thread-summary-turns.ts`, `taint.ts`; `services/agent-worker/src/guard/gate-mode.ts`; `services/agent-runtime/src/workflows/compact-thread.ts`, `thread-compact-subscriber.ts`, `thread-compact-record.ts`, `cancelled-context.ts`; `services/memory-engine/src/thread-turns.ts`, `context.ts`, `admin.ts`, `retrieval/sources.ts`, `retrieval/context-rank.ts`; `services/platform-api/src/thread-actions.ts`, `thread-store.ts`; `services/policy-guard/src/config.rs`, `eval/taint.rs`, `eval/mod.rs`, `api/propose.rs`, `api/gate_facts.rs`; `packages/runtime-contracts/src/index.ts` (`threadCompactedPayloadSchema`), `run-context.ts`, `provenance.ts`; `apps/web-app/src/chat/sideTurns.ts`, `commands/threadInfoCommands.ts`; migrations `0273` to `0278`, `0281`, `0282`, `0283`, and the `thread_state` lines of `0330`, `0331`, `0337`.
