import type { ApiEvent, ThreadItem } from '../api';
import { initialChatState, type ChatState } from './chatState';
import { chatWithSubAgents } from './subAgentSignals';
import { ONE_TO_ONE, ONE_TO_ONE_LOG, ROOM, ROOM_LOG } from './threadLog-harness';
import { initialThreadState, threadReducer, type ThreadState } from './threadReducer';

const ENDS = new Set(['task.completed', 'task.failed', 'task.cancelled']);

/** What the thread shows: turns (notes included), pending tasks and task extras. */
const shown = (state: ChatState) => ({
  turns: state.turns,
  pending: state.pending,
  extras: state.extras,
});

/** Today's full load: every item in order through the conversation reducer. */
function fullLoad(log: ThreadItem[], threadId: string): ChatState {
  return log.reduce(
    (state, event) => chatWithSubAgents(state, { type: 'event', event, threadId }),
    initialChatState,
  );
}

/** The server's openTasks of a latest page starting at `start`: unfinished tasks created before it. */
function openTasks(log: ThreadItem[], start: number): ApiEvent[] {
  const ended = new Set(log.filter((e) => ENDS.has(e.type)).map((e) => (e as ApiEvent).task_id));
  return log
    .slice(0, start)
    .filter((e): e is ApiEvent => e.type === 'task.created' && !ended.has((e as ApiEvent).task_id))
    .reverse();
}

/** The latest page from the last cut, then each older page down to the first item. */
function loadInPages(log: ThreadItem[], threadId: string, cuts: number[]): ThreadState {
  const bounds = [0, ...cuts, log.length];
  const start = bounds[bounds.length - 2];
  const events = [...openTasks(log, start).reverse(), ...log.slice(start)];
  let state = threadReducer(initialThreadState, { type: 'page', events, threadId });
  for (let i = bounds.length - 3; i >= 0; i -= 1) {
    const older = log.slice(bounds[i], bounds[i + 1]);
    state = threadReducer(state, { type: 'prepend', events: older, threadId });
  }
  return state;
}

/** Every single cut, every pair of cuts, and every fixed page size. */
function splits(length: number): number[][] {
  const points = Array.from({ length: length + 1 }, (_, i) => i);
  const pairs = points.flatMap((a) => points.filter((b) => b >= a).map((b) => [a, b]));
  const sizes = points.slice(1).map((size) => points.filter((p) => p > 0 && p % size === 0));
  return [...points.map((p) => [p]), ...pairs, ...sizes];
}

describe.each([
  ['1:1', ONE_TO_ONE_LOG, ONE_TO_ONE],
  ['room', ROOM_LOG, ROOM],
])('paged loading of the recorded %s log', (_name, log, threadId) => {
  const full = shown(fullLoad(log, threadId));

  it('records a log that shows notes, failures, extras and an open task', () => {
    expect(full.pending).toHaveLength(1);
    expect(full.turns.some((turn) => turn.role === 'note')).toBe(true);
    expect(Object.keys(full.extras ?? {}).length).toBeGreaterThan(0);
  });

  it.each(splits(log.length))('equals the full load when cut at %p', (...cuts) => {
    expect(shown(loadInPages(log, threadId, cuts))).toEqual(full);
  });
});

describe('local state across a prepend', () => {
  const cut = ONE_TO_ONE_LOG.findIndex(
    (e) => e.type === 'message.received' && e.payload.text === 'again',
  );
  const older = ONE_TO_ONE_LOG.slice(0, cut);
  const window = ONE_TO_ONE_LOG.slice(cut);
  const act = (state: ThreadState, ...actions: Parameters<typeof threadReducer>[1][]) =>
    actions.reduce(threadReducer, state);
  const opened = act(initialThreadState, { type: 'page', events: window, threadId: ONE_TO_ONE });
  const prepend = (state: ThreadState) =>
    threadReducer(state, { type: 'prepend', events: older, threadId: ONE_TO_ONE });

  it('keeps an unsent optimistic turn last, still awaiting its task', () => {
    const turn = { id: 'user-local', role: 'user' as const, text: 'one more' };
    const sent = act(opened, { type: 'sent', turn }, { type: 'phase', phase: 'still' });
    const next = prepend(sent);
    expect(next.turns.at(-1)).toEqual(turn);
    expect(next.turns.length).toBe(fullLoad(ONE_TO_ONE_LOG, ONE_TO_ONE).turns.length + 1);
    expect(next).toMatchObject({ awaiting: 1, working: true, phase: 'still' });
    expect(next.activity).toBe(sent.activity);
  });

  it('keeps a retried failure card gone and a failed send shown', () => {
    const failure = opened.turns.find((turn) => turn.role === 'failure');
    const retried = act(
      opened,
      { type: 'retried', id: failure?.id ?? '' },
      { type: 'sendFailed', message: 'offline' },
    );
    const next = prepend(retried);
    expect(next.turns.some((turn) => turn.role === 'failure')).toBe(false);
    expect(next.turns.at(-1)).toMatchObject({ role: 'error', text: 'Error: offline' });
    expect(next.retries).toEqual(retried.retries);
  });

  it('keeps a message sent while the window loaded confirmed, after the older history', () => {
    const turn = { id: 'user-local', role: 'user' as const, text: 'again' };
    const page = { type: 'page' as const, events: window, threadId: ONE_TO_ONE };
    const next = prepend(act(initialThreadState, { type: 'sent', turn }, page));
    const full = fullLoad(ONE_TO_ONE_LOG, ONE_TO_ONE).turns;
    const mine = full.findIndex((t) => t.text === 'again');
    expect(next.turns.map((t) => t.id)).toEqual(full.map((t, i) => (i === mine ? turn.id : t.id)));
    expect(next.turns[mine]).toMatchObject({ confirmed: true });
    expect(next.awaiting).toBe(0);
  });

  it('changes nothing for an empty older page', () => {
    const empty = threadReducer(opened, { type: 'prepend', events: [], threadId: ONE_TO_ONE });
    expect(empty).toBe(opened);
  });
});
