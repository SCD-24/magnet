import { useCallback, useEffect, useReducer, useRef } from 'react';
import { ApiError, HTTP_FORBIDDEN, type Api, type Approval, type DecisionInput } from '../api';
import type { StepUpState } from '../auth';

/** Stream event types that mean the approval list changed. */
export const APPROVAL_EVENT_PREFIX = 'approval.';
const PENDING = 'pending';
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
  { type: 'loaded'; approvals: Approval[] } | { type: 'card'; id: string; ui: CardUi };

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
  return { state, refresh, decide, verify, markVerified };
}
