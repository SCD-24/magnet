import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, describeApiError, isUnauthorized } from '../api';
import type { StreamFactory } from '../stream';
import { isPlanEvent, needsCount } from './planSignals';
import type {
  DevGateView,
  GateCalls,
  PlanChecksView,
  PlanDetail,
  PlanListItem,
  PlanRiskFlag,
  PlansApi,
  SetDevGateBody,
} from './plansApi';

const HTTP_CONFLICT = 409;
/** Shown when an action met a newer version of the plan; the plan is read again. */
export const PLAN_CHANGED_TEXT = 'The plan changed. Read it again before you answer.';
/** Shown when a check action named a check or proposal that is no longer there. */
export const CHECK_UNKNOWN_TEXT = 'These checks changed. Reload the plan.';
/** Shown when approving would pass the most checks a repository can have. */
export const CHECK_CAP_TEXT = 'This repository already has the most checks it can have.';
/** Shown when the gate answered that it no longer waits for, or changed under, the commit shown. */
export const GATE_CHANGED_TEXT = 'The plan changed. Reload.';
/** Shown when switching the gate off needs the user to confirm it is them. */
export const GATE_STEP_UP_TEXT = "Confirm it's you to switch this off.";
const GATE_CHANGED_REASONS = new Set(['gate_not_waiting', 'gate_changed']);
const CHECK_TEXTS: Record<string, string> = {
  check_unknown: CHECK_UNKNOWN_TEXT,
  check_cap: CHECK_CAP_TEXT,
};

/** Inputs of {@link usePlans}. */
export interface UsePlansDeps {
  api: Pick<PlansApi, 'listPlans'>;
  agentId: string;
  /** Only the plans of this thread when given. */
  threadId?: string;
  /** Live stream; the list is read again on a plan event of the agent. */
  stream?: StreamFactory;
  onUnauthorized: () => void;
}

/** Inputs of {@link usePlan}. */
export interface UsePlanDeps {
  api: Pick<PlansApi, 'getPlan' | 'approvePlan' | 'clearPlanRisk' | 'acknowledgeFinding'>;
  planId: string;
  /** Live stream; the plan is read again on a plan event of its agent. */
  stream?: StreamFactory;
  onUnauthorized: () => void;
}

/** Inputs of {@link usePlanChecks}. */
export interface UsePlanChecksDeps {
  api: Pick<PlansApi, 'decideChecks' | 'setCheck' | 'removeCheck' | 'setRepoChecks'>;
  planId: string;
  /** Receives the fresh checks of every successful action. */
  onChecks: (checks: PlanChecksView) => void;
  onUnauthorized: () => void;
}

/** Inputs of {@link usePlanGate}. */
export interface UsePlanGateDeps {
  api: Pick<GateCalls, 'acknowledgeGate' | 'setDevGate'>;
  planId: string;
  /** The agent whose gate switches are set. */
  agentId: string;
  /** Reads the plan again, after an acknowledgement and when the gate changed. */
  onReload: () => void;
  onUnauthorized: () => void;
}

/** Calls `refresh` on every plan event of the agent; no agent id subscribes to nothing. */
function useRefreshOnPlanEvent(
  stream: StreamFactory | undefined,
  agentId: string | undefined,
  refresh: () => void,
): void {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    if (!stream || !agentId) return undefined;
    const noop = (): void => undefined;
    const tasks = new Set<string>();
    return stream({
      onEvent: (item) => isPlanEvent(item, agentId, tasks) && latest.current(),
      onAuthError: noop,
      onReconnect: noop,
    });
  }, [stream, agentId]);
}

/** Runs `call`, a throw included, as a promise. */
function attempt<T>(call: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve) => resolve(call()));
}

/**
 * The agent's plans, read when the agent or thread changes and again on a plan event. A failed
 * read, or an api without listPlans, shows no plans; an unauthorized one calls onUnauthorized.
 * @param deps - the plans client, the agent, the thread, the stream and the callback.
 * @returns the plans, how many wait on the user, and a reload.
 */
export function usePlans(deps: UsePlansDeps) {
  const { agentId, threadId, stream } = deps;
  const [plans, setPlans] = useState<PlanListItem[]>([]);
  const latest = useRef(deps);
  latest.current = deps;
  const live = useRef(0);
  const reload = useCallback((): void => {
    const run = ++live.current;
    const { api, onUnauthorized } = latest.current;
    attempt(() => api.listPlans(agentId, threadId)).then(
      (next) => run === live.current && setPlans(next),
      (error: unknown) => {
        if (run !== live.current) return;
        if (isUnauthorized(error)) onUnauthorized();
        setPlans([]);
      },
    );
  }, [agentId, threadId]);
  useEffect(() => {
    setPlans([]);
    reload();
  }, [reload]);
  useRefreshOnPlanEvent(stream, agentId, reload);
  return { plans, needs: needsCount(plans), reload };
}

type Messages = { load: string | null; action: string | null };
type SetMessages = (update: (m: Messages) => Messages) => void;

/** Handles a failed read of the plan: unauthorized calls back, any other sets the load message. */
function loadFailed(error: unknown, onUnauthorized: () => void, setMessages: SetMessages): void {
  if (isUnauthorized(error)) onUnauthorized();
  else setMessages((m) => ({ ...m, load: describeApiError(error) }));
}

/** The plan, read when `planId` changes and on `reload`; a failure sets the load message. */
function usePlanDetail(deps: UsePlanDeps, setMessages: SetMessages) {
  const { planId } = deps;
  const [plan, setPlan] = useState<PlanDetail | null>(null);
  const latest = useRef(deps);
  latest.current = deps;
  const live = useRef(0);
  const reload = useCallback((): void => {
    const run = ++live.current;
    const { api, onUnauthorized } = latest.current;
    attempt(() => api.getPlan(planId)).then(
      (next) => {
        if (run !== live.current) return;
        setPlan(next);
        setMessages((m) => ({ ...m, load: null }));
      },
      (error: unknown) => run === live.current && loadFailed(error, onUnauthorized, setMessages),
    );
  }, [planId, setMessages]);
  return { plan, setPlan, reload, live };
}

type Detail = ReturnType<typeof usePlanDetail>;

/** The message an action failure sets, or null for an unauthorized one. */
function actionFailure(error: unknown, deps: UsePlanDeps, reload: () => void): string | null {
  if (isUnauthorized(error)) {
    deps.onUnauthorized();
    return null;
  }
  const changed = error instanceof ApiError && error.status === HTTP_CONFLICT;
  if (!changed || error.reason !== 'plan_changed') return describeApiError(error);
  reload();
  return PLAN_CHANGED_TEXT;
}

type SetAction = (text: string | null) => void;
type Action = (plan: PlanDetail) => Promise<PlanDetail>;

/** Sends one action for the shown plan; its answer replaces the plan, a failure sets the message. */
async function sendAction(
  call: Action,
  shown: PlanDetail,
  ctx: { deps: UsePlanDeps; detail: Detail; setAction: SetAction },
): Promise<void> {
  try {
    const next = await call(shown);
    ctx.detail.live.current += 1;
    ctx.detail.setPlan(next);
  } catch (error) {
    ctx.setAction(actionFailure(error, ctx.deps, ctx.detail.reload));
  }
}

/** Runs one action at a time with the shown plan's version and shows its answer. */
function usePlanAction(deps: UsePlanDeps, detail: Detail, setAction: SetAction) {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = async (call: Action): Promise<void> => {
    const shown = detail.plan;
    if (running.current || !shown) return;
    running.current = true;
    setBusy(true);
    setAction(null);
    await sendAction(call, shown, { deps, detail, setAction });
    running.current = false;
    setBusy(false);
  };
  return { busy, run };
}

/**
 * One plan and the user's actions on it: approve, clear a risk flag and acknowledge a finding.
 * Each sends the shown plan's version and shows the answer; a 409 plan_changed reads the plan
 * again and says so, any other failure shows the text of describeApiError.
 * @param deps - the plans client, the plan id, the stream and the callback.
 * @returns the plan, the message, whether an action runs, the actions and a reload.
 */
export function usePlan(deps: UsePlanDeps) {
  const { api, planId, stream } = deps;
  const [messages, setMessages] = useState<Messages>({ load: null, action: null });
  const detail = usePlanDetail(deps, setMessages);
  const setAction = (action: string | null): void => setMessages((m) => ({ ...m, action }));
  const { busy, run } = usePlanAction(deps, detail, setAction);
  const { reload } = detail;
  useEffect(() => reload(), [reload]);
  useRefreshOnPlanEvent(stream, detail.plan?.agent_id, reload);
  return {
    plan: detail.plan?.id === planId ? detail.plan : null,
    error: messages.action ?? messages.load,
    busy,
    approve: () => run((plan) => api.approvePlan(planId, plan.version)),
    clearRisk: (flag: PlanRiskFlag) =>
      run((plan) => api.clearPlanRisk(planId, [flag], plan.version)),
    acknowledge: (findingId: string) => run(() => api.acknowledgeFinding(planId, findingId)),
    setChecks: (checks: PlanChecksView): void => {
      detail.live.current += 1;
      detail.setPlan((shown) => (shown ? { ...shown, check_setup: checks } : shown));
    },
    reload,
  };
}

/** The message a failed check action shows, or null for an unauthorized one. */
function checkFailure(error: unknown, onUnauthorized: () => void): string | null {
  if (isUnauthorized(error)) {
    onUnauthorized();
    return null;
  }
  const reason = error instanceof ApiError ? error.reason : '';
  return CHECK_TEXTS[reason] ?? describeApiError(error);
}

/** Runs one check action at a time; its answer goes to `onChecks`, a failure sets the error. */
function useCheckRunner(deps: UsePlanChecksDeps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const latest = useRef(deps);
  latest.current = deps;
  const run = async (call: () => Promise<PlanChecksView>): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      latest.current.onChecks(await call());
    } catch (failure) {
      setError(checkFailure(failure, latest.current.onUnauthorized));
    }
    running.current = false;
    setBusy(false);
  };
  return { busy, error, run };
}

/**
 * The user's decisions on a plan's repository checks: approve or reject proposals, enable or
 * disable a check, set its paths, remove it and say the repository has no checks. One action
 * runs at a time; each success passes the answer to `onChecks`, which replaces the plan's checks
 * with no second read. A failure shows its text; check_unknown and check_cap have their own.
 * @param deps - the plans client, the plan id and the callbacks.
 * @returns the actions, whether one runs and the failure text.
 */
export function usePlanChecks(deps: UsePlanChecksDeps) {
  const { api, planId } = deps;
  const { busy, error, run } = useCheckRunner(deps);
  return {
    busy,
    error,
    decide: (approve: string[], reject: string[]) =>
      run(() => api.decideChecks(planId, { approve, reject })),
    setEnabled: (checkId: string, enabled: boolean) =>
      run(() => api.setCheck(planId, checkId, { enabled })),
    setPaths: (checkId: string, paths: string[]) =>
      run(() => api.setCheck(planId, checkId, { paths })),
    remove: (checkId: string) => run(() => api.removeCheck(planId, checkId)),
    setNoChecks: (noChecks: boolean) =>
      run(() => api.setRepoChecks(planId, { no_checks: noChecks })),
  };
}

/** What a failed gate action sets: the message, and whether the user must confirm it is them. */
function gateFailure(error: unknown, deps: UsePlanGateDeps): { text: string; stepUp: boolean } {
  if (isUnauthorized(error)) {
    deps.onUnauthorized();
    return { text: '', stepUp: false };
  }
  if (error instanceof ApiError && error.code === 'step_up_required') {
    return { text: GATE_STEP_UP_TEXT, stepUp: true };
  }
  if (error instanceof ApiError && GATE_CHANGED_REASONS.has(error.reason)) {
    deps.onReload();
    return { text: GATE_CHANGED_TEXT, stepUp: false };
  }
  return { text: describeApiError(error), stepUp: false };
}

/** Runs one gate action at a time; a failure sets the message and `needsStepUp`. */
function useGateRunner(deps: UsePlanGateDeps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsStepUp, setNeedsStepUp] = useState(false);
  const running = useRef(false);
  const latest = useRef(deps);
  latest.current = deps;
  const run = async (call: () => Promise<void>): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    setNeedsStepUp(false);
    try {
      await call();
    } catch (failure) {
      const failed = gateFailure(failure, latest.current);
      setError(failed.text || null);
      setNeedsStepUp(failed.stepUp);
    }
    running.current = false;
    setBusy(false);
  };
  return { busy, error, needsStepUp, run, latest };
}

/**
 * The user's actions on a plan's ship gate: acknowledge the commit shown and set the agent's gate
 * switches. One action runs at a time. Switching `require_gate` off without a recent step-up
 * answers 403 step_up_required, which sets `needsStepUp`; the answer of a switch replaces `devGate`.
 * A 409 gate_not_waiting or gate_changed reads the plan again and says so.
 * @param deps - the plans client, the plan, its agent and the callbacks.
 * @returns the actions, whether one runs, the failure text, `needsStepUp` and the latest switches.
 */
export function usePlanGate(deps: UsePlanGateDeps) {
  const { api, planId, agentId } = deps;
  const [devGate, setDevGate] = useState<DevGateView | null>(null);
  const { run, latest, ...state } = useGateRunner(deps);
  return {
    ...state,
    devGate,
    acknowledge: (commit: string) =>
      run(async () => {
        await api.acknowledgeGate(planId, commit);
        latest.current.onReload();
      }),
    setSwitch: (body: SetDevGateBody) =>
      run(async () => setDevGate(await api.setDevGate(agentId, body))),
  };
}
