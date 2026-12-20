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
export const PLAN_CHANGED_TEXT = 'The plan changed. Read it again before you answer.';
export const CHECK_UNKNOWN_TEXT = 'These checks changed. Reload the plan.';
export const CHECK_CAP_TEXT = 'This repository already has the most checks it can have.';
export const GATE_CHANGED_TEXT = 'The plan changed. Reload.';
export const GATE_STEP_UP_TEXT = "Confirm it's you to switch this off.";
const GATE_CHANGED_REASONS = new Set(['gate_not_waiting', 'gate_changed']);
const CHECK_TEXTS: Record<string, string> = {
  check_unknown: CHECK_UNKNOWN_TEXT,
  check_cap: CHECK_CAP_TEXT,
};

export interface UsePlansDeps {
  api: Pick<PlansApi, 'listPlans'>;
  agentId: string;
  threadId?: string;
  stream?: StreamFactory;
  onUnauthorized: () => void;
}

export interface UsePlanDeps {
  api: Pick<PlansApi, 'getPlan' | 'approvePlan' | 'clearPlanRisk' | 'acknowledgeFinding'>;
  planId: string;
  stream?: StreamFactory;
  onUnauthorized: () => void;
}

export interface UsePlanChecksDeps {
  api: Pick<PlansApi, 'decideChecks' | 'setCheck' | 'removeCheck' | 'setRepoChecks'>;
  planId: string;
  onChecks: (checks: PlanChecksView) => void;
  onUnauthorized: () => void;
}

export interface UsePlanGateDeps {
  api: Pick<GateCalls, 'acknowledgeGate' | 'setDevGate'>;
  planId: string;
  agentId: string;
  onReload: () => void;
  onUnauthorized: () => void;
}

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

function attempt<T>(call: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve) => resolve(call()));
}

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

function loadFailed(error: unknown, onUnauthorized: () => void, setMessages: SetMessages): void {
  if (isUnauthorized(error)) onUnauthorized();
  else setMessages((m) => ({ ...m, load: describeApiError(error) }));
}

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

function checkFailure(error: unknown, onUnauthorized: () => void): string | null {
  if (isUnauthorized(error)) {
    onUnauthorized();
    return null;
  }
  const reason = error instanceof ApiError ? error.reason : '';
  return CHECK_TEXTS[reason] ?? describeApiError(error);
}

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
