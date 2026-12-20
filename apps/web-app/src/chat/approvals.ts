import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  ApiError,
  isUnauthorized,
  HTTP_FORBIDDEN,
  type Api,
  type Approval,
  type DecisionInput,
  type DecisionScope,
} from '../api';
import type { PrAnswer } from '../approvalTypes';
import type { StepUpState } from '../auth';
import { approvalDomId } from './ApprovalCard';
import { withPrAnswer } from './prAnswer';
import { isEgressApproval } from './runScope';

export const APPROVAL_EVENT_PREFIX = 'approval.';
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
const MESSAGE_ONCE_ONLY = 'This approval can only be once. Use Approve once.';
const MESSAGE_RUN_GONE = 'This approval is no longer available. Ask the agent to try again.';
const RUN_REFUSALS = new Set([
  'run_scope_high_risk',
  'run_scope_needs_host',
  'run_scope_needs_run',
  'run_scope_not_enforcing',
  'host_not_exact',
]);
const ROW_SELECTOR = '[data-approval-row]';

export type CardPhase =
  'idle' | 'submitting' | 'step_up_required' | 'verified' | 'resolved' | 'error';

export type CardOutcome = 'approved' | 'denied' | 'expired' | 'decided';

export interface CardUi {
  phase: CardPhase;
  reason?: string;
  outcome?: CardOutcome;
  ruleError?: string;
  onlyOnce?: boolean;
}

export interface ApprovalsState {
  approvals: Approval[];
  ui: Record<string, CardUi>;
}

export type ApprovalsAction =
  | { type: 'loaded'; approvals: Approval[] }
  | { type: 'card'; id: string; ui: CardUi }
  | { type: 'remove'; id: string };

export const initialApprovalsState: ApprovalsState = { approvals: [], ui: {} };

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

function lingers(ui: CardUi | undefined): boolean {
  return ui?.phase === 'resolved' && !ui.ruleError;
}

export function moveFocusFromCard(id: string, following: string[]): void {
  const card = document.getElementById(approvalDomId(id))?.closest('article');
  if (!card?.contains(document.activeElement)) return;
  if (card.querySelectorAll(ROW_SELECTOR).length > 1) return;
  const actions = following.map((next) =>
    document
      .getElementById(approvalDomId(next))
      ?.closest('article')
      ?.querySelector<HTMLElement>(ACTION_SELECTOR),
  );
  const target =
    actions.find((action) => action) ?? document.querySelector<HTMLElement>(COMPOSER_SELECTOR);
  target?.focus();
}

export function groupApprovals(approvals: Approval[]): Approval[][] {
  const groups: Approval[][] = [];
  const byRun = new Map<string, Approval[]>();
  for (const approval of approvals) {
    const run = approval.destinationGate === true ? approval.runId : null;
    const group = run ? byRun.get(run) : undefined;
    if (group) group.push(approval);
    else {
      const created = [approval];
      groups.push(created);
      if (run) byRun.set(run, created);
    }
  }
  return groups;
}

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

export function cardAfterError(error: unknown, approval: Approval): CardUi | null {
  if (!(error instanceof ApiError)) return { phase: 'error', reason: MESSAGE_FAILED };
  if (error.code === 'unauthorized') return null;
  if (error.code === 'step_up_required') return { phase: 'step_up_required' };
  if (error.code === 'conflict' && error.reason === REASON_EXPIRED) {
    return { phase: 'resolved', outcome: 'expired', reason: MESSAGE_EXPIRED };
  }
  if (error.code === 'conflict' && error.reason === REASON_DECIDED) {
    return { phase: 'resolved', outcome: 'decided' };
  }
  if (error.code === 'conflict' && RUN_REFUSALS.has(error.reason)) {
    const reason = isEgressApproval(approval) ? MESSAGE_RUN_GONE : MESSAGE_ONCE_ONLY;
    return { phase: 'error', reason, onlyOnce: true };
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

export interface ApprovalsDeps {
  api: Api;
  threadId: string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
}

export interface Approvals {
  state: ApprovalsState;
  refresh: () => void;
  decide: (
    approval: Approval,
    approve: boolean,
    alwaysAllow: boolean,
    scope?: DecisionScope,
    prAnswer?: PrAnswer,
  ) => void;
  verify: (approval: Approval) => void;
  markVerified: (id: string) => void;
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
        if (isUnauthorized(error)) onUnauthorized();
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

function decisionInput(
  approval: Approval,
  approve: boolean,
  alwaysAllow: boolean,
  scope?: DecisionScope,
): DecisionInput {
  const { actionHash } = approval;
  if (approval.destinationGate === true && scope) return { approve, actionHash, scope };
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
    (...[approval, approve, alwaysAllow, scope, prAnswer]: Parameters<Approvals['decide']>) => {
      const input = withPrAnswer(decisionInput(approval, approve, alwaysAllow, scope), prAnswer);
      card(approval.id, { phase: 'submitting' });
      api
        .decideApproval(approval.id, input)
        .then((res) => card(approval.id, resolvedCard(res)))
        .catch((error: unknown) => {
          const next = cardAfterError(error, approval);
          if (next === null) return onUnauthorized();
          card(approval.id, next);
          if (next.phase !== 'step_up_required') refresh();
        });
    },
    [api, card, onUnauthorized, refresh],
  );
}

type Timers = Map<string, ReturnType<typeof setTimeout>>;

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
