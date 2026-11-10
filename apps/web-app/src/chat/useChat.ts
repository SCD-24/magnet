import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch } from 'react';
import { describeApiError, isUnauthorized, type Agent, type Api, type ThreadItem } from '../api';
import type { StepUpState } from '../auth';
import type { StreamFactory, StreamHandlers } from '../stream';
import { APPROVAL_EVENT_PREFIX, useApprovals, type Approvals } from './approvals';
import {
  STALLED_AFTER_MS,
  STILL_WORKING_AFTER_MS,
  useTaskTimers,
  waitingTaskIds,
} from './useTaskTimers';
import { gateByLookup, streamMode, useThreadChoice, type StreamMode } from './useThreadChoice';
import {
  chatReducer,
  initialChatState,
  pendingView,
  retryTurn,
  type ChatAction,
  type ChatState,
  type PendingView,
  type Turn,
} from './chatState';
import { postBody, sentTurn } from './messageBody';

/** Dependencies of a conversation. */
export interface ChatDeps {
  agent: Agent;
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  /** Starts the step-up re-authentication for an approval. */
  stepUp: (state: StepUpState) => Promise<void>;
  /** Called when the backend or stream reports the session is no longer valid. */
  onUnauthorized: () => void;
  /** Step-up state returned by the redirect: reopens that thread and marks the card verified. */
  resume?: StepUpState;
  /** Deep-linked approval: reopens its thread without marking it verified. */
  focus?: StepUpState;
  /** An agent message opened from a card: reopens its thread and loads the history. */
  reopen?: ReopenTarget;
  /**
   * Room to chat in: its id is the thread id, history is loaded, and messages carry no target
   * agent (the Platform routes them by mention and lead).
   */
  room?: { id: string };
  /** Start a new thread instead of reopening the agent's latest one (the New chat action). */
  fresh?: boolean;
}

/** Thread to reopen and the message to scroll to in it. */
export interface ReopenTarget {
  threadId: string;
  messageId: string;
}

export { STALLED_AFTER_MS, STILL_WORKING_AFTER_MS };

/** What useChat returns. */
export interface Chat {
  state: ChatState;
  posting: boolean;
  /** Thread id to upload attachments to; undefined until the thread lookup settled. */
  threadId?: string;
  send: (text: string, attachments?: Turn['attachments']) => void;
  /** The pending row's phase while a turn is pending; undefined otherwise. */
  pending?: PendingView;
  /** Retries the message of a failure card (or the stalled row) as a new attempt, once. */
  retry: (turnId: string) => void;
  /** Stops waiting for the pending turn (client side only). */
  cancel: () => void;
  /** Stops waiting for one task of a room (one woken agent); the others keep going. */
  cancelTask: (taskId: string) => void;
  approvals: Approvals;
  /** Status of loading a reopened thread's history ('idle' for a fresh thread). */
  history: HistoryStatus;
  /** Reloads the history after an error; no-op for a fresh thread. */
  retryHistory: () => void;
}

/** Loading state of a reopened thread's history. */
export type HistoryStatus = 'idle' | 'loading' | 'error';

interface StreamArgs {
  stream: StreamFactory;
  api: Api;
  threadId: string;
  dispatch: Dispatch<ChatAction>;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  /** Whether to wait for the thread lookup, start a new thread or load an existing one. */
  mode: StreamMode;
  setHistory: Dispatch<HistoryStatus>;
}

/** Re-fetch the whole thread from its start; the reducer dedupes by event id. */
async function pageThrough(
  api: Api,
  threadId: string,
  feed: (event: ThreadItem) => void,
  isActive: () => boolean,
): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await api.getThreadEvents(threadId, { after: cursor });
    if (!isActive()) return;
    page.events.forEach(feed);
    cursor = page.nextAfter ?? undefined;
  } while (cursor);
}

function singleFlight(run: () => Promise<void>, isActive: () => boolean): () => void {
  let running = false;
  let again = false;
  const loop = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    do {
      again = false;
      await run();
    } while (again && isActive());
    running = false;
  };
  return () => void loop();
}

interface LoaderArgs {
  api: Api;
  threadId: string;
  feed: (event: ThreadItem) => void;
  isActive: () => boolean;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  setHistory: Dispatch<HistoryStatus>;
}

/** Loads the whole history and reports its status; only the latest load may report. */
function makeHistoryLoader(a: LoaderArgs): () => void {
  let latest = 0;
  return () => {
    latest += 1;
    const mine = latest;
    a.refreshApprovals();
    pageThrough(a.api, a.threadId, a.feed, a.isActive)
      .then((): HistoryStatus | null => 'idle')
      .catch((error: unknown): HistoryStatus | null => {
        if (!isUnauthorized(error)) return 'error';
        if (a.isActive()) a.onUnauthorized();
        return null;
      })
      .then((status) => {
        if (status && a.isActive() && mine === latest) a.setHistory(status);
      });
  };
}

function makeCatchUp(a: LoaderArgs): () => void {
  const guard = (error: unknown): void => {
    // A stale catch-up (thread switched or effect torn down) must not sign the user out.
    if (a.isActive() && isUnauthorized(error)) a.onUnauthorized();
  };
  return singleFlight(() => {
    a.refreshApprovals();
    return pageThrough(a.api, a.threadId, a.feed, a.isActive).catch(guard);
  }, a.isActive);
}

function makeFeed(args: StreamArgs): (event: ThreadItem) => void {
  const { dispatch, threadId, refreshApprovals } = args;
  return (event) => {
    if (event.type.startsWith(APPROVAL_EVENT_PREFIX)) refreshApprovals();
    dispatch({ type: 'event', event, threadId });
  };
}

/** The retry of a failed history load: a no-op for a fresh thread. */
function historyRetry(resumed: boolean, setHistory: Dispatch<HistoryStatus>, load: () => void) {
  return () => {
    if (!resumed) return;
    setHistory('loading');
    load();
  };
}

function streamHandlers(
  args: StreamArgs,
  feed: StreamHandlers['onEvent'],
  catchUp: () => void,
): StreamHandlers {
  const onAlive = (taskId: string): void => args.dispatch({ type: 'alive', taskId });
  return { onEvent: feed, onAuthError: args.onUnauthorized, onReconnect: catchUp, onAlive };
}

function useStreamEvents(args: StreamArgs): () => void {
  const { stream, api, threadId, dispatch, onUnauthorized, refreshApprovals } = args;
  const { mode, setHistory } = args;
  const retryRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (mode === 'wait') return undefined;
    const resumed = mode === 'resumed';
    let active = true;
    const isActive = (): boolean => active;
    const feed = makeFeed(args);
    const loader = { api, threadId, feed, isActive, onUnauthorized, refreshApprovals, setHistory };
    const catchUp = makeCatchUp(loader);
    const load = makeHistoryLoader(loader);
    retryRef.current = historyRetry(resumed, setHistory, load);
    setHistory(resumed ? 'loading' : 'idle');
    if (resumed) load();
    const close = stream(streamHandlers(args, feed, catchUp));
    return () => {
      active = false;
      close();
    };
  }, [stream, api, threadId, dispatch, onUnauthorized, refreshApprovals, mode, setHistory]);
  return useCallback(() => retryRef.current(), []);
}

function useMarkVerified(resume: StepUpState | undefined, approvals: Approvals): void {
  const done = useRef(false);
  const { markVerified, state } = approvals;
  useEffect(() => {
    if (!resume || done.current) return;
    if (!state.approvals.some((approval) => approval.id === resume.approvalId)) return;
    done.current = true;
    markVerified(resume.approvalId);
  }, [resume, state.approvals, markVerified]);
}

interface SendArgs {
  deps: ChatDeps;
  threadId: string;
  dispatch: Dispatch<ChatAction>;
  setPosting: (posting: boolean) => void;
}

function useSend({ deps, threadId, dispatch, setPosting }: SendArgs): Chat['send'] {
  const { api, newId, onUnauthorized, room } = deps;
  return useCallback(
    (text: string, attachments?: Turn['attachments']) => {
      const quiet = room !== undefined;
      const turn = sentTurn(`user-${newId()}`, text, attachments);
      dispatch({ type: 'sent', turn, quiet });
      setPosting(true);
      api
        .postMessage(postBody(deps, threadId, turn))
        .catch((error: unknown) =>
          isUnauthorized(error)
            ? onUnauthorized()
            : dispatch({ type: 'sendFailed', message: describeApiError(error) }),
        )
        .finally(() => setPosting(false));
    },
    [api, deps, room, newId, threadId, onUnauthorized, dispatch, setPosting],
  );
}

/**
 * Stops waiting for the pending turn: the client forgets its tasks, shows 'Stopped.' and clears
 * the working state.
 * TODO: the Platform has no cancel API yet. Once it does, call it here so the task really stops;
 * until then a cancelled task may still finish and its reply will still be shown.
 */
function cancelTurn(dispatch: Dispatch<ChatAction>): void {
  dispatch({ type: 'cancel' });
}

function useCancel(dispatch: Dispatch<ChatAction>): Chat['cancel'] {
  return useCallback(() => cancelTurn(dispatch), [dispatch]);
}

function useCancelTask(dispatch: Dispatch<ChatAction>): Chat['cancelTask'] {
  return useCallback((taskId: string) => dispatch({ type: 'cancelTask', taskId }), [dispatch]);
}

/** Posts the message again; a failed post brings the failure card back. */
function resend(a: SendArgs, id: string, user: Turn, card: Turn | undefined): Promise<void> {
  const { deps, threadId, dispatch } = a;
  const quiet = deps.room !== undefined;
  return deps.api
    .postMessage(postBody(deps, threadId, user, card?.agentId))
    .then(() => undefined)
    .catch((error: unknown) => {
      if (isUnauthorized(error)) deps.onUnauthorized();
      else dispatch({ type: 'retryFailed', turn: card, quiet, message: describeApiError(error) });
    });
}

/** Resends the message of a failed or stalled turn once, without a second user bubble. */
function useRetry(args: SendArgs, state: ChatState) {
  const { dispatch, setPosting } = args;
  const latest = useRef(state);
  const inFlight = useRef(new Set<string>());
  useEffect(() => {
    latest.current = state;
  });
  return useCallback(
    (id: string) => {
      const user = retryTurn(latest.current, id);
      if (user === undefined || inFlight.current.has(id)) return;
      inFlight.current.add(id);
      const card = latest.current.turns.find((turn) => turn.id === id);
      dispatch({ type: 'retried', id, quiet: args.deps.room !== undefined });
      setPosting(true);
      void resend(args, id, user, card).finally(() => {
        inFlight.current.delete(id);
        setPosting(false);
      });
    },
    [args, dispatch, setPosting],
  );
}

/** True while an approval of the thread is open: the turn waits on the user, not on the agent. */
function isWaiting(approvals: Approvals, working: boolean): boolean {
  const { approvals: list, ui } = approvals.state;
  return working && list.some((approval) => (ui[approval.id]?.phase ?? 'idle') !== 'resolved');
}

/**
 * Moves a pending turn from thinking to still working to stalled when nothing happens. The clock
 * restarts on every event (the reducer bumps `activity`), when the send POST returns and when an
 * approval stops waiting; it is paused while the send is in flight or an approval is open.
 */
function usePendingTimers(state: ChatState, paused: boolean, dispatch: Dispatch<ChatAction>): void {
  const { working, phase, activity } = state;
  useEffect(() => {
    if (!working || paused || phase === 'stalled') return undefined;
    const thinking = phase === 'thinking';
    const delay = thinking ? STILL_WORKING_AFTER_MS : STALLED_AFTER_MS - STILL_WORKING_AFTER_MS;
    const timer = setTimeout(
      () => dispatch({ type: 'phase', phase: thinking ? 'still' : 'stalled' }),
      delay,
    );
    return () => clearTimeout(timer);
  }, [working, paused, phase, activity, dispatch]);
  useEffect(() => {
    if (!paused) dispatch({ type: 'touch' });
  }, [paused, dispatch]);
}

interface ActionsArgs {
  deps: ChatDeps;
  threadId: string;
  state: ChatState;
  approvals: Approvals;
  dispatch: Dispatch<ChatAction>;
}

/** Send, retry and cancel, plus the pending-row view with its timers running. */
function useActions({ deps, threadId, state, approvals, dispatch }: ActionsArgs) {
  const [posting, setPosting] = useState(false);
  const args = { deps, threadId, dispatch, setPosting };
  const waiting = isWaiting(approvals, state.working);
  const perAgent = deps.room !== undefined;
  usePendingTimers(state, perAgent || posting || waiting, dispatch);
  useTaskTimers(state, waitingTaskIds(approvals), perAgent, dispatch);
  return {
    posting,
    send: useSend(args),
    retry: useRetry(args, state),
    cancel: useCancel(dispatch),
    cancelTask: useCancelTask(dispatch),
    pending: pendingView(state, waiting),
  };
}

/**
 * Drives one conversation with one agent: the thread reopened after step-up, a room's thread, or
 * (for a plain 1:1 chat) the agent's latest existing thread, else a fresh one. Sending waits for
 * that lookup.
 * @param deps - agent, backend, stream, id generator and unauthorized handler.
 * @returns state plus a send function.
 */
export function useChat(deps: ChatDeps): Chat {
  const { api, stream, newId, stepUp, onUnauthorized, resume, focus, reopen } = deps;
  const choice = useThreadChoice({
    api,
    agentId: deps.agent.id,
    newId,
    onUnauthorized,
    reopenedThreadId: (resume ?? focus ?? reopen)?.threadId,
    roomId: deps.room?.id,
    fresh: deps.fresh,
  });
  const { threadId } = choice;
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const approvals = useApprovals({ api, threadId, stepUp, onUnauthorized });
  const refreshApprovals = approvals.refresh;
  const [history, setHistory] = useState<HistoryStatus>(choice.initialHistory);
  const args = { stream, api, threadId, dispatch, onUnauthorized, refreshApprovals };
  const retryHistory = useStreamEvents({ ...args, mode: streamMode(choice), setHistory });
  useMarkVerified(resume, approvals);
  const actions = useActions({ deps, threadId, state, approvals, dispatch });
  const gated = gateByLookup(choice, { ...actions, history, retryHistory });
  const known = choice.status === 'ready' ? threadId : undefined;
  return { ...actions, state, approvals, ...gated, threadId: known };
}
