import { useCallback, useEffect, useReducer, useRef } from 'react';
import { ApiError, HTTP_FORBIDDEN, type Api, type Approval, type DecisionInput } from '../api';
import type { StepUpState } from '../auth';
import { approvalDomId } from './ApprovalCard';

/** Stream event types that mean the approval list changed. */
export const APPROVAL_EVENT_PREFIX = 'approval.';
/** How long a decided card shows its outcome before it leaves the chat. */
export const RESOLVED_LINGER_MS = 3000;
const PENDING = 'pending';
const ACTION_SELECTOR = 'button:not(:disabled), input:not(:disabled)';
const COMPOSER_SELECTOR = 'textarea[aria-label="Message"]';
const REASON_EXPIRED = 'approval_expired';
const REASON_DECIDED = 'already_decided';
const MESSAGE_EXPIRED = 'This request expired. Ask the agent to try again.';
const MESSAGE_CHANGED = 'This request changed. Review it and try again.';
const MESSAGE_FAILED = 'Could not record your decision. Try again.';
const MESSAGE_FORBIDDEN = 'You are not allowed to decide this request.';

/** Phase of one approval card. */
export type CardPhase =
  'idle' | 'submitting' | 'step_up_required' | 'verified' | 'resolved' | 'error';

/** How a resolved card ended. */
export type CardOutcome = 'approved' | 'denied' | 'expired' | 'decided';

/** UI state of one approval card. */
export interface CardUi {
  phase: CardPhase;
  /** Inline error text when phase is 'error'. */
  reason?: string;
  outcome?: CardOutcome;
  /** Why 'Always allow' could not be saved, when the approval itself succeeded. */
  ruleError?: string;
}

/** State of the approvals of one thread. */
export interface ApprovalsState {
  approvals: Approval[];
  ui: Record<string, CardUi>;
}

/** Actions accepted by approvalsReducer. */
export type ApprovalsAction =
  | { type: 'loaded'; approvals: Approval[] }
  | { type: 'card'; id: string; ui: CardUi }
  | { type: 'remove'; id: string };

/** No approvals loaded. */
export const initialApprovalsState: ApprovalsState = { approvals: [], ui: {} };

/** Idle card state. */
export const IDLE: CardUi = { phase: 'idle' };

function byId(a: Approval, b: Approval): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function isLocallyHeld(ui: CardUi | undefined): boolean {
  return ui?.phase === 'resolved' || ui?.phase === 'submitting';
}

function withoutCard(state: ApprovalsState, id: string): ApprovalsState {
  const ui = { ...state.ui };
  delete ui[id];
  return { approvals: state.approvals.filter((approval) => approval.id !== id), ui };
}

/** Whether a card shows its outcome briefly and then leaves on its own. */
function lingers(ui: CardUi | undefined): boolean {
  return ui?.phase === 'resolved' && !ui.ruleError;
}

/**
 * Moves focus out of a card that is about to be removed, so it never falls to the page body.
 * @param id - the card being removed.
 * @param following - ids of the cards after it, in display order.
 */
export function moveFocusFromCard(id: string, following: string[]): void {
  const card = document.getElementById(approvalDomId(id));
  if (!card?.contains(document.activeElement)) return;
  const actions = following.map((next) =>
    document.getElementById(approvalDomId(next))?.querySelector<HTMLElement>(ACTION_SELECTOR),
  );
  const target =
    actions.find((action) => action) ?? document.querySelector<HTMLElement>(COMPOSER_SELECTOR);
  target?.focus();
}

/**
 * Reducer of the approval cards: server lists replace pending cards, cards resolved here stay.
 * @param state - current state.
 * @param action - what happened.
 * @returns the next state.
 */
export function approvalsReducer(state: ApprovalsState, action: ApprovalsAction): ApprovalsState {
  if (action.type === 'card') {
    return { ...state, ui: { ...state.ui, [action.id]: action.ui } };
  }
  if (action.type === 'remove') return withoutCard(state, action.id);
  const fetched = new Set(action.approvals.map((approval) => approval.id));
  const kept = state.approvals.filter(
    (approval) => !fetched.has(approval.id) && isLocallyHeld(state.ui[approval.id]),
  );
  return { ...state, approvals: [...action.approvals, ...kept].sort(byId) };
}

/** Translates a failed decision into the next card state; null means the session ended. */
export function cardAfterError(error: unknown): CardUi | null {
  if (!(error instanceof ApiError)) return { phase: 'error', reason: MESSAGE_FAILED };
  if (error.code === 'unauthorized') return null;
  if (error.code === 'step_up_required') return { phase: 'step_up_required' };
  if (error.code === 'conflict' && error.reason === REASON_EXPIRED) {
    return { phase: 'resolved', outcome: 'expired', reason: MESSAGE_EXPIRED };
  }
  if (error.code === 'conflict' && error.reason === REASON_DECIDED) {
    return { phase: 'resolved', outcome: 'decided' };
  }
  if (error.code === 'conflict') return { phase: 'error', reason: MESSAGE_CHANGED };
  if (error.code === 'not_found') {
    return { phase: 'resolved', outcome: 'expired', reason: MESSAGE_EXPIRED };
  }
  if (error.status === HTTP_FORBIDDEN) return { phase: 'error', reason: MESSAGE_FORBIDDEN };
  return { phase: 'error', reason: MESSAGE_FAILED };
}

async function loadPending(api: Api, threadId: string): Promise<Approval[]> {
  const all: Approval[] = [];
  let after: string | undefined;
  do {
    const page = await api.listApprovals({ threadId, status: PENDING, after });
    all.push(...page.approvals);
    after = page.nextAfter ?? undefined;
  } while (after);
  return all;
}

/** Dependencies of useApprovals. */
export interface ApprovalsDeps {
  api: Api;
  threadId: string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
}

/** What useApprovals returns. */
export interface Approvals {
  state: ApprovalsState;
  /** Re-fetches the pending approvals of the thread. */
  refresh: () => void;
  decide: (approval: Approval, approve: boolean, alwaysAllow: boolean) => void;
  /** Starts the step-up redirect for an approval. */
  verify: (approval: Approval) => void;
  /** Marks an approval as verified after returning from the step-up redirect. */
  markVerified: (id: string) => void;
  /** Removes a card at once, e.g. one kept because its always-allow rule failed to save. */
  dismiss: (id: string) => void;
}

type Dispatch = (action: ApprovalsAction) => void;

function useApprovalLoader(
  { api, threadId, onUnauthorized }: ApprovalsDeps,
  dispatch: Dispatch,
): () => void {
  const latest = useRef(0);
  const refresh = useCallback(() => {
    latest.current += 1;
    const ticket = latest.current;
    loadPending(api, threadId)
      .then((approvals) => {
        if (ticket === latest.current) dispatch({ type: 'loaded', approvals });
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.code === 'unauthorized') onUnauthorized();
      });
  }, [api, threadId, onUnauthorized, dispatch]);
  useEffect(() => {
    refresh();
    return () => {
      latest.current += 1;
    };
  }, [refresh]);
  return refresh;
}

function decisionInput(approval: Approval, approve: boolean, alwaysAllow: boolean): DecisionInput {
  const { actionHash } = approval;
  return approve ? { approve, actionHash, alwaysAllow } : { approve: false, actionHash };
}

function resolvedCard(res: { approved: boolean; ruleError?: string }): CardUi {
  const outcome = res.approved ? 'approved' : 'denied';
  return res.ruleError
    ? { phase: 'resolved', outcome, ruleError: res.ruleError }
    : { phase: 'resolved', outcome };
}

function useApprovalDecide(
  { api, onUnauthorized }: ApprovalsDeps,
  card: (id: string, ui: CardUi) => void,
  refresh: () => void,
): Approvals['decide'] {
  return useCallback(
    (approval: Approval, approve: boolean, alwaysAllow: boolean) => {
      const input = decisionInput(approval, approve, alwaysAllow);
      card(approval.id, { phase: 'submitting' });
      api
        .decideApproval(approval.id, input)
        .then((res) => card(approval.id, resolvedCard(res)))
        .catch((error: unknown) => {
          const next = cardAfterError(error);
          if (next === null) return onUnauthorized();
          card(approval.id, next);
          if (next.phase !== 'step_up_required') refresh();
        });
    },
    [api, card, onUnauthorized, refresh],
  );
}

type Timers = Map<string, ReturnType<typeof setTimeout>>;

/** Timers of lingering cards; all are cleared when the thread changes and on unmount. */
function useLingerTimers(threadId: string): React.MutableRefObject<Timers> {
  const timers = useRef<Timers>(new Map());
  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach(clearTimeout);
      pending.clear();
    };
  }, [threadId]);
  return timers;
}

/** Starts one RESOLVED_LINGER_MS timer per lingering card that has none yet. */
function useLingerSchedule(
  ui: ApprovalsState['ui'],
  threadId: string,
  timers: React.MutableRefObject<Timers>,
  remove: (id: string) => void,
): void {
  useEffect(() => {
    for (const [id, card] of Object.entries(ui)) {
      if (!lingers(card) || timers.current.has(id)) continue;
      timers.current.set(
        id,
        setTimeout(() => remove(id), RESOLVED_LINGER_MS),
      );
    }
  }, [ui, threadId, remove, timers]);
}

/**
 * Removes decided cards RESOLVED_LINGER_MS after they resolve; cards with a rule error stay.
 * @param state - current approvals state.
 * @param dispatch - reducer dispatch.
 * @param threadId - timers are dropped when it changes or on unmount.
 * @returns removes one card now, moving focus off it first.
 */
function useResolvedLinger(state: ApprovalsState, dispatch: Dispatch, threadId: string) {
  const latest = useRef(state);
  const timers = useLingerTimers(threadId);
  useEffect(() => {
    latest.current = state;
  });
  const remove = useCallback(
    (id: string) => {
      clearTimeout(timers.current.get(id));
      timers.current.delete(id);
      const ids = latest.current.approvals.map((approval) => approval.id);
      moveFocusFromCard(id, ids.slice(ids.indexOf(id) + 1));
      dispatch({ type: 'remove', id });
    },
    [dispatch, timers],
  );
  useLingerSchedule(state.ui, threadId, timers, remove);
  return remove;
}

/**
 * Loads the pending approvals of a thread and submits decisions.
 * @param deps - backend, thread, step-up trigger and unauthorized handler.
 * @returns state and actions.
 */
export function useApprovals(deps: ApprovalsDeps): Approvals {
  const { stepUp, threadId } = deps;
  const [state, dispatch] = useReducer(approvalsReducer, initialApprovalsState);
  const refresh = useApprovalLoader(deps, dispatch);
  const card = useCallback((id: string, ui: CardUi) => dispatch({ type: 'card', id, ui }), []);
  const decide = useApprovalDecide(deps, card, refresh);
  const verify = useCallback(
    (approval: Approval) =>
      void stepUp({ approvalId: approval.id, threadId, agentId: approval.agentId }),
    [stepUp, threadId],
  );
  const markVerified = useCallback((id: string) => card(id, { phase: 'verified' }), [card]);
  const dismiss = useResolvedLinger(state, dispatch, threadId);
  return { state, refresh, decide, verify, markVerified, dismiss };
}
