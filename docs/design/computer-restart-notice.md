# Computer restart notice (WP-1b, Refs #1, #182)

What the user is told in a thread when their computer was cold-booted after a restore, and how
the web app shows it. This is the wording and rendering spec; the subscriber that writes the line
is WP-1b's code, and it builds from this page.

## Who sees it, and what they need

- **User:** talking to one agent, the computer (VM) behind it was woken from a saved state.
  The saved state was unusable, so it started from scratch instead.
- **They already know:** the agent works on a desktop with windows and programs. They do not know
  what a snapshot is and must never have to.
- **They need to learn, in this order:** that something was lost, what was lost, and what was not.
  They do not need a cause, a reason code or an action. There is nothing for them to do, so the
  line has no button and no link.

## Copy

Two lines, both owner-decided on 2026-12-18 (issue #182). Use them verbatim; do not reword per reason.

| Case | Text |
|---|---|
| Fallback cold boot: the snapshot was unusable (`snapshot_refused`, `snapshot_rejected`, `after_consume`, `owner_mismatch`, and any later reason that means unexpected loss) | `Your computer had to restart. Open windows and running programs were lost. Files are kept.` |
| Routine identity-renewal cold boot (`identity_renewal`) | `Your computer restarted for a routine security refresh. Open windows were closed. Files in your home folder are kept.` |

Rules for these lines:

- **Never name the reason code.** `reason` is not shown, not in a tooltip and not under a "Details"
  toggle. Four different causes would give the user four things they cannot act on.
- **Never say the computer is running, ready or back.** The `computer.restore_fell_back` event can be
  appended even if the later desktop-ready step fails (infosec-mag, #182). The line reports what
  happened to the old state, not the state now. Do not add "now", "again", "is ready" or "is back".
  If the computer then fails to come up, the existing failure turn and computer status say so.
- **"Files are kept" (fallback line) and "Files in your home folder are kept" (routine line) are claims about the home disk and shared files.** The cold boot keeps the
  home disk (WP-1a). Do not shorten it to "Nothing was lost", which is false.
- **The lines describe the restart, not what happens after it.** After a cold boot `computer-runtime`
  may start recorded programs again (`lifecycle/replay.rs`), so a window can open after the line.
  That is accepted: "Open windows were closed" is past tense and stays true, and the programs-restored
  wake tells the agent what came back. Do not change the sentence to "No windows are open" or add "Programs are
  restarted"; the first is false after a replay and the second is a promise (next rule). If testing
  shows users read a reopened window as a contradiction, the fix is in the agent's next turn, not here.
- **Do not promise that agents restart programs.** Agents get a `vm_restarted` wake and may or may
  not restart anything. The line says what was lost, not what comes next.
- The line is plain text, built from the two constants below. No user, agent or event data is
  interpolated, so nothing needs escaping.

Constants (web-app, next to `dropNoteCopy.ts`, or in the new notice module):

```ts
export const RESTART_FALLBACK_TEXT =
  'Your computer had to restart. Open windows and running programs were lost. Files are kept.';
export const RESTART_ROUTINE_TEXT =
  'Your computer restarted for a routine security refresh. Open windows were closed. Files in your home folder are kept.';
```

### Decided: the routine line also says windows were closed (judgement, not tested with users)

A routine renewal is also a cold boot, so open windows are closed there too. The owner's first
sentence alone would under-inform a user with an unsaved document open in a window on a long-idle
computer. The shipped line (`computer.restart_routine`, `computerRestartNote.ts`) keeps the owner's
sentence verbatim and adds `Open windows were closed. Files in your home folder are kept.` The owner's
sentence alone was the first version of this page; if the owner objects to the addition, only
`RESTART_ROUTINE_TEXT` changes.

Plan-mag accepted the addition for the owner on 2026-12-20, with one fix: "Files in your home folder
are kept." instead of "Files are kept." Files outside `/home` live on the root disk, which a cold boot
can replace with a fresh copy of the image (`rootfs::prepare`), so the shorter sentence would be too
broad. Only `/home` (the workspace volume) and the shared disk are kept. The fallback line keeps the
owner's exact words and is unchanged. The first sentence is true on every path that shows the notice:
the notice is written only from `computer.restore_fell_back`, which `computer-runtime` appends only
when a restore returned `Restored::ColdBoot(_)`. A cold boot builds a new VMM and boots the guest from
its disk, so no process of the old guest, windows included, is carried over.

## Dependency the routine line has on WP-1a2 and WP-1a3

The contract first shipped (`computer.restore_fell_back`, WP-1a2, migration 0340) excluded
`identity_renewal`: `ColdBootReason::is_fallback()` is false for it, and
`RESTORE_FELL_BACK_REASONS` rejected it. `plan-answers-open-questions.md` §3 had decided "no line for
renewal"; the owner decision in #182 reverses that. WP-1a3 closes the gap: the runtime now emits the
same event for `identity_renewal` (the `is_fallback()` guard in `report_fell_back` is gone, and
`RESTORE_FELL_BACK_REASONS` accepts `identity_renewal`). The payload also carries `kind`
(`shared` | `isolated`) and `agent_id` (null iff shared). `is_fallback()` stays as a classifier only:
WP-1b maps a fallback reason to the fallback line and `identity_renewal` to the routine line.

## Where and how it is shown

**Reuse the existing `note` turn. Do not add a new turn type.** Notes already exist for refused and
dropped messages, compaction and cancellation (`role: 'note'`, `NoteTurn` in `Thread.tsx`,
`.turn-note` in `workingFor.css`). The earlier plan found no "system line" type; this is it.

| Aspect | Value |
|---|---|
| Turn | `{ id: 'computer-restart-<event id>', role: 'note', text, reason }` |
| `reason` / `data-reason` | `computer.restart_fallback` or `computer.restart_routine` (selects the text; not shown) |
| Element | the existing `<li class="turn-note">` in the thread list |
| Type | 13/18 (`--font-size-sm`), `--color-text-2` (7.2:1 on surface in light, 7.6:1 in dark) |
| Position | in event order, indented like other notes (`--turn-indent`), 8px (`--space-2`) above and below the neighbouring turns, as `.turn-note` already does |
| Fill, border, icon | none. The sentence carries the meaning; no colour or icon is needed to read it. A warning colour would make a harmless-to-the-files event look like an error |
| Interactive | no. Not focusable, no button, no "Dismiss". It stays in the history like any note |
| Width | wraps to the thread column (`--thread-max`: 760px minimum, 90% of the pane, 1200px cap) less `--turn-indent` (44px). At 390px wide the fallback line is two lines and the routine line is three (measured in the e2e render, Inter 13px, 298px of text width; the routine line is 722px long on one line, the fallback line 568px); on a 1280px window each is one line (842px of text width). No truncation, no ellipsis |

I chose the quiet inline note over a banner or a divider with rules for these reasons. A banner
needs dismissal state and is wrong once the user has read it. The compaction divider (rules on both
sides) marks "everything above is summarised", which is a different meaning. The loss here is
already past; the user needs to read it when they scroll back, in place, next to the agent turn
that follows it. This is my judgement; whether users notice the line at this weight can only be
settled by testing.

### Screen readers

- The line is a list item in the `Conversation` list, so it is read in place.
- It must also be announced when it arrives, because it reports a loss. Add one branch to
  `threadAnnouncement` (`roomAnnouncement.ts`): when the last turn is a note with one of the two
  reasons above, return its text. The existing polite live region then speaks it once. Without this
  branch notes are silent unless they are the cancel or pause notes.
- It does not count as a new message for the unread count or the "new messages" pill: notes are
  already excluded in `scrollEntries.ts` (`role !== 'note'`). Leave that as it is. The agent's
  turn that follows is what raises the unread state.

### States

| State | Behaviour |
|---|---|
| No restart ever | Nothing. No placeholder |
| One fallback | One line, once. The event id makes it idempotent: a replayed event gives the same turn id and no second line |
| Two fallbacks in a row | Two lines, one per event. Do not merge: each is a separate loss, and the time between them is on the day divider |
| Older history loaded | The line is part of history like any note and appears in event order |
| Thread archived or no active thread for the agent | Nothing is written (the subscriber skips it, as `programs-restored-subscriber.ts` does for `no_thread` and `thread_archived`) |
| Room thread | No line. The VM belongs to an agent's 1:1 thread; a room line would repeat for every member. Revisit if users ask |
| Event payload invalid or `reason` unknown | An unknown but well-formed reason shows the fallback line, because the safe default is to tell the user about a possible loss. A malformed payload is skipped and logged |
| Computer fails to start after the cold boot | The line stays as written. The failure is shown by the existing failure turn |
| Dark mode, forced-colors, 200% zoom | Text colour token only, no custom colour, so nothing to adjust |

## Which threads get the line

One line per agent thread on that computer, in the same threads where `programs-restored-subscriber`
creates its wake (the user's active 1:1 thread of each agent on the VM). The computer is shared by
the user's agents, so a restart affects all of them; showing it only in one thread would leave the
user of another agent with unexplained lost windows. This is a judgement: the cheaper version, one
thread only (the agent that triggered the wake), is acceptable for a first release but leaves that gap.

## How the web app gets it (implementation note, my recommendation)

Do **not** store the line as a model-visible turn row. History rows are replayed to the model;
a note the model never needs would cost tokens and could be read as an instruction. The agent
already learns of the restart through `vm_restarted`.

Follow `thread.compacted`: the subscriber appends a thread-scoped event, `platform-api` history
returns it for that thread, and `sideTurns.ts`-style code maps it to the note turn above.

- Cost: a new event type in the writer's allow-list (a migration, like 0275 for `thread.compacted`),
  the history allow-list in `services/platform-api/src/events.ts`, and `subscriber-read-types`
  registration for the new subscriber (0340 deliberately left `runtime_subscriber_read` alone, so
  WP-1b's migration adds `computer.restore_fell_back` there).
- Suggested payload: `{ threadId, kind: 'fallback' | 'routine' }`. No reason code, no vm_id, no
  text: the web app owns the wording, so a copy fix is a web change only.

## Tests the web change needs

- `applyComputerRestart` unit test: the event gives one `note` turn with the exact text; a
  replay of the same event id adds nothing; an event for another thread adds nothing.
- `threadAnnouncement` test: the last turn being the note returns its text.
- Component test: the `NoteTurn` renders the text in `li.turn-note` with no button or link.
- Visual check at 390px and 1280px, light and dark: the line is readable, wraps, and does not
  collide with the next agent turn.
- Not testable without a live computer: that a real fallback produces the line end to end.
