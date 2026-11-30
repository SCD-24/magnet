import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import type { StepUpState } from '../auth';
import type { StreamFactory } from '../stream';
import { useApprovals, type Approvals } from './approvals';
import {
  hasOpenQuestion,
  useQuestionTap,
  useQuestions,
  waitingQuestionTaskIds,
  type Questions,
} from './questions';
import {
  STALLED_AFTER_MS,
  STILL_WORKING_AFTER_MS,
  phaseDelayMs,
  useTaskTimers,
  waitingTaskIds,
} from './useTaskTimers';
import { pendingStatus } from './taskClocks';
import { gateByLookup, streamMode, useThreadChoice, type ThreadChoice } from './useThreadChoice';
import {
  pendingView,
  retryTurn,
  type ChatAction,
  type ChatState,
  type PendingView,
  type Turn,
} from './chatState';
import { pausedTasks } from './controlPause';
import { postBody, sentTurn } from './messageBody';
import { isThreadArchived, sendErrorText } from './sendFailure';
import { sideBody, useSideSend, type SendSide } from './useSideSend';
import { initialThreadState, threadReducer } from './threadReducer';
import { useStop, type StopActions } from './useStop';
import { useOlderRetry, type OlderRetryArgs } from './useOlderRetry';
import {
  useThreadHistory,
  type HistoryStatus,
  type PreviousPages,
  type ThreadHistoryArgs,
} from './useThreadHistory';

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
  /** Asks the server to stop the running task; the row says 'Stopping…' until it is cancelled. */
  cancel: StopActions['cancel'];
  /** Asks the server to stop one task of a room (one woken agent); the others keep going. */
  cancelTask: StopActions['cancelTask'];
  /** Stops every pending task of the thread, then sends; resolves false when nothing was sent. */
  sendNow: StopActions['sendNow'];
  approvals: Approvals;
  /** Questions agents asked in the thread, answered with option cards. */
  questions: Questions;
  /** Status of loading a reopened thread's history ('idle' for a fresh thread). */
  history: HistoryStatus;
  /** Reloads the history after an error; no-op for a fresh thread. */
  retryHistory: () => void;
  /** The thread's older history: whether some is left, its load status, and Load previous. */
  previous: PreviousPages;
  /** Posts a side question (`/btw`); rejects when the post failed. */
  sendSide: SendSide;
  /** True once a post was refused because the thread is archived. */
  archived: boolean;
}

export type { HistoryStatus, PreviousPages };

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
  /** Called when a post was refused because the thread is archived. */
  onArchived: () => void;
}

/** Reports a failed post: the session ended, or the failure (an archived chat says so). */
function sendFailed(a: SendArgs, error: unknown, report: (message: string) => void): void {
  if (isUnauthorized(error)) return a.deps.onUnauthorized();
  if (isThreadArchived(error)) a.onArchived();
  report(sendErrorText(error));
}

function useSend(args: SendArgs): Chat['send'] {
  const { deps, threadId, dispatch, setPosting, onArchived } = args;
  const { api, newId, room } = deps;
  return useCallback(
    (text: string, attachments?: Turn['attachments']) => {
      const quiet = room !== undefined;
      const turn = sentTurn(`user-${newId()}`, text, attachments);
      dispatch({ type: 'sent', turn, quiet });
      setPosting(true);
      const a = { deps, threadId, dispatch, setPosting, onArchived };
      api
        .postMessage(postBody(deps, threadId, turn))
        .catch((error: unknown) =>
          sendFailed(a, error, (message) => dispatch({ type: 'sendFailed', message })),
        )
        .finally(() => setPosting(false));
    },
    [api, deps, room, newId, threadId, dispatch, setPosting, onArchived],
  );
}

/** Whether a retry adds nothing to wait for: in a room (per agent) or of a side question. */
function quietRetry(deps: ChatDeps, card: Turn | undefined): boolean {
  return deps.room !== undefined || card?.side === true;
}

/** Posts the message again (a side question as one); a failed post brings the card back. */
function resend(a: SendArgs, id: string, user: Turn, card: Turn | undefined): Promise<void> {
  const { deps, threadId, dispatch } = a;
  const quiet = quietRetry(deps, card);
  const body = card?.side
    ? sideBody(deps, threadId, user.text, card.agentId)
    : postBody(deps, threadId, user, card?.agentId);
  return deps.api
    .postMessage(body)
    .then(() => undefined)
    .catch((error: unknown) =>
      sendFailed(a, error, (message) =>
        dispatch({ type: 'retryFailed', turn: card, quiet, message }),
      ),
    );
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
      dispatch({ type: 'retried', id, quiet: quietRetry(args.deps, card) });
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
  const status = pendingStatus(state);
  useEffect(() => {
    if (!working || paused || phase === 'stalled') return undefined;
    const thinking = phase === 'thinking';
    const delay = phaseDelayMs(phase, status);
    const timer = setTimeout(
      () => dispatch({ type: 'phase', phase: thinking ? 'still' : 'stalled' }),
      delay,
    );
    return () => clearTimeout(timer);
  }, [working, paused, phase, activity, status, dispatch]);
  useEffect(() => {
    if (!paused) dispatch({ type: 'touch' });
  }, [paused, dispatch]);
}

interface ActionsArgs {
  deps: ChatDeps;
  threadId: string;
  state: ChatState;
  approvals: Approvals;
  questions: Questions;
  dispatch: Dispatch<ChatAction>;
  /** The older pages: a failure card whose message is older than them loads it first. */
  previous: OlderRetryArgs['previous'];
  onArchived: () => void;
}

/** Send, retry and cancel, plus the pending-row view with its timers running. */
function useActions(input: ActionsArgs) {
  const { deps, threadId, state, approvals, dispatch, previous } = input;
  const [posting, setPosting] = useState(false);
  const args = { deps, threadId, dispatch, setPosting, onArchived: input.onArchived };
  const waiting = isWaiting(approvals, state.working);
  const asking = state.working && hasOpenQuestion(input.questions);
  const perAgent = deps.room !== undefined;
  const paused = pausedTasks(state);
  usePendingTimers(state, perAgent || posting || waiting || asking || paused.size > 0, dispatch);
  const asked = waitingQuestionTaskIds(input.questions, state.owners, state.pending);
  const held = new Set([...waitingTaskIds(approvals), ...asked, ...paused.keys()]);
  useTaskTimers(state, held, perAgent, dispatch);
  const send = useSend(args);
  const { api, onUnauthorized } = deps;
  const stops = useStop({ api, dispatch, onUnauthorized, state, send, setPosting });
  return {
    posting,
    send,
    retry: useOlderRetry({ retry: useRetry(args, state), state, previous }),
    ...stops,
    pending: pendingView(state, waiting, asking),
  };
}

/** How the history loads: the stream mode, and the message a reopened thread opens at. */
function historyMode(choice: ThreadChoice, reopen: ReopenTarget | undefined) {
  const target = reopen?.threadId === choice.threadId ? reopen.messageId : undefined;
  return { mode: streamMode(choice), target };
}

interface FeedExtras {
  choice: ThreadChoice;
  reopen: ReopenTarget | undefined;
  questions: Questions;
  approvals: Approvals;
}

/** Streams the thread and loads its history; approvals and questions are fed from the same items. */
function useFeed(
  base: Omit<ThreadHistoryArgs, 'mode' | 'target' | 'refreshApprovals'>,
  x: FeedExtras,
) {
  const dispatch = useQuestionTap(base.dispatch, x.questions.ingest);
  const refreshApprovals = x.approvals.refresh;
  return useThreadHistory({
    ...base,
    dispatch,
    refreshApprovals,
    ...historyMode(x.choice, x.reopen),
  });
}

/** The thread the conversation shows: a room's, a reopened one, a fresh one or the latest. */
function useChoice(deps: ChatDeps): ThreadChoice {
  const { api, newId, onUnauthorized, resume, focus, reopen } = deps;
  return useThreadChoice({
    api,
    agentId: deps.agent.id,
    newId,
    onUnauthorized,
    reopenedThreadId: (resume ?? focus ?? reopen)?.threadId,
    roomId: deps.room?.id,
    fresh: deps.fresh,
  });
}

/**
 * Drives one conversation with one agent: the thread reopened after step-up, a room's thread, or
 * (for a plain 1:1 chat) the agent's latest existing thread, else a fresh one. Sending waits for
 * that lookup.
 * @param deps - agent, backend, stream, id generator and unauthorized handler.
 * @returns state plus a send function.
 */
export function useChat(deps: ChatDeps): Chat {
  const { api, stream, stepUp, onUnauthorized, resume, reopen } = deps;
  const choice = useChoice(deps);
  const { threadId } = choice;
  const [state, dispatch] = useReducer(threadReducer, initialThreadState);
  const questions = useQuestions({ api, threadId, onUnauthorized });
  const approvals = useApprovals({ api, threadId, stepUp, onUnauthorized });
  const [history, setHistory] = useState<HistoryStatus>(choice.initialHistory);
  const feed = { stream, api, threadId, dispatch, onUnauthorized, setHistory };
  const { retryHistory, previous } = useFeed(feed, { choice, reopen, questions, approvals });
  useMarkVerified(resume, approvals);
  const [archived, setArchived] = useState(false);
  const onArchived = useCallback(() => setArchived(true), []);
  const base = { deps, threadId, state, approvals, questions, dispatch, previous, onArchived };
  const actions = useActions(base);
  const sendSide = useSideSend(deps, threadId, onArchived);
  const gated = gateByLookup(choice, { ...actions, history, retryHistory });
  const known = choice.status === 'ready' ? threadId : undefined;
  const extra = { previous, threadId: known, sendSide, archived };
  return { ...actions, state, approvals, questions, ...gated, ...extra };
}
