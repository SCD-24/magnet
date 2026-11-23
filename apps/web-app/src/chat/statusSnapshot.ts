import type { ChatState, TaskFacts, ToolProgressItem } from './chatTypes';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

/** A snapshot of a pending task: a heading time and the sentences that describe it. */
export interface StatusSnapshot {
  /** ISO time the snapshot was taken. */
  asOf: string;
  /** The summary, in sentences. */
  body: string;
}

function ms(iso: string | undefined): number | undefined {
  const time = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
}

/**
 * A duration as '45 s', '10 min 45 s' or '1 h 5 min'.
 * @param millis - the duration; negative values (clock skew) read as zero.
 * @returns the text.
 */
export function formatDuration(millis: number): string {
  const seconds = Math.floor(Math.max(0, millis) / MS_PER_SECOND);
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  if (minutes >= MINUTES_PER_HOUR) {
    return `${String(Math.floor(minutes / MINUTES_PER_HOUR))} h ${String(minutes % MINUTES_PER_HOUR)} min`;
  }
  const rest = seconds % SECONDS_PER_MINUTE;
  if (minutes > 0) {
    const mins = `${String(minutes)} min`;
    return rest === 0 ? mins : `${mins} ${String(rest)} s`;
  }
  return `${String(seconds)} s`;
}

function since(iso: string | undefined, now: number): string | undefined {
  const at = ms(iso);
  return at === undefined ? undefined : formatDuration(now - at);
}

function stepsText(tools: ToolProgressItem[]): string {
  const done = tools.filter((tool) => tool.state === 'done').length;
  const failed = tools.filter((tool) => tool.state === 'failed').length;
  if (done === 0 && failed === 0) return '';
  const steps = `${String(done)} ${done === 1 ? 'step' : 'steps'} done`;
  return failed > 0 ? ` ${steps}, ${String(failed)} failed.` : ` ${steps}.`;
}

function runningText(facts: TaskFacts, now: number): string {
  const total = since(facts.startedAt, now);
  const head = total === undefined ? 'Running.' : `Running for ${total}.`;
  const live = facts.tools.filter((tool) => tool.state === 'running');
  const current = live[live.length - 1];
  const age = current ? since(current.startedAt, now) : undefined;
  let now_: string;
  if (!current) now_ = ' Thinking, no tool running.';
  else now_ = age === undefined ? ` Now: ${current.label}.` : ` Now: ${current.label}, for ${age}.`;
  const last = since(facts.lastAt, now);
  const tail = current && last !== undefined ? ` Last activity ${last} ago.` : '';
  return `${head}${now_}${stepsText(facts.tools)}${tail}`;
}

/**
 * Builds the status snapshot of a pending task from the events the client already holds: no
 * request, no model, no tool inputs or outputs.
 *
 * Durations are the client clock minus the server's `occurred_at`, so a client clock that runs
 * ahead makes them too long (a behind clock is clamped to zero). Accepted for slice 1; the
 * server `asOf` in #815 removes the skew.
 * @param facts - event times and tool lines of the task.
 * @param nowMs - the time of the snapshot, in epoch milliseconds.
 * @returns the snapshot.
 */
export function buildSnapshot(facts: TaskFacts, nowMs: number): StatusSnapshot {
  const asOf = new Date(nowMs).toISOString();
  const waiting = facts.tools.find((tool) => tool.state === 'waiting');
  if (waiting) return { asOf, body: `Waiting for your approval: ${waiting.label}.` };
  // No 'quiet' branch: a long tool emits no events, so silence does not mean the task is dead.
  // The running text, with 'Last activity … ago', is always true. A 'No activity' line needs the
  // server's heartbeat (#815).
  return { asOf, body: runningText(facts, nowMs) };
}

/**
 * The facts of one pending task.
 * @param state - current state.
 * @param taskId - the task.
 * @returns its start and last event times and its tool lines.
 */
export function taskFacts(state: ChatState, taskId: string): TaskFacts {
  return { ...state.taskTimes?.[taskId], tools: state.toolProgress?.[taskId] ?? [] };
}

function earliest(values: (string | undefined)[], pick: 'min' | 'max'): string | undefined {
  const known = values.flatMap((value) => (ms(value) === undefined ? [] : [value as string]));
  if (known.length === 0) return undefined;
  const sorted = [...known].sort((a, b) => (ms(a) ?? 0) - (ms(b) ?? 0));
  return pick === 'min' ? sorted[0] : sorted[sorted.length - 1];
}

/**
 * The facts of a 1:1 chat's pending row, which stands for every pending task: the earliest
 * start, the latest event and all tool lines.
 * @param state - current state.
 * @returns `{ facts }` while a task is pending, else nothing.
 */
export function pendingFacts(state: ChatState): { facts?: TaskFacts } {
  if (state.pending.length === 0) return {};
  const each = state.pending.map((id) => taskFacts(state, id));
  return {
    facts: {
      startedAt: earliest(
        each.map((f) => f.startedAt),
        'min',
      ),
      lastAt: earliest(
        each.map((f) => f.lastAt),
        'max',
      ),
      tools: each.flatMap((f) => f.tools),
    },
  };
}
