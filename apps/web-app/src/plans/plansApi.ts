import { z } from 'zod';
import {
  AckGateBody,
  ApprovePlanBody,
  ClearPlanRiskBody,
  DecideChecksBody,
  DevGateView,
  PlanChecksView,
  PlanDetail,
  PlanList,
  type PlanListItem,
  SetCheckBody,
  SetDevGateBody,
  SetRepoChecksBody,
} from '@magnet/api-contract/plan-view';
import type { PlanRiskFlag } from '@magnet/api-contract/plan';
import { DecideRepoStandardsBody } from '@magnet/api-contract/dev-standards';
import { send, withQuery, type ApiConfig } from '../api';

/** The answer of an acknowledged gate. */
const AckGateResult = z.object({
  state: z.string(),
  commit: z.string(),
  acked_at: z.string().nullable(),
});
/** Inferred type of the answer of {@link PlansApi.acknowledgeGate}. */
export type AckGateResult = z.infer<typeof AckGateResult>;

export type { DevGateView, PlanChecksView, PlanDetail, PlanListItem, PlanRiskFlag, SetDevGateBody };

/**
 * Calls of the Plan view API (`/v1/agents/:id/plans` and `/v1/plans/:id`). Failures reject with
 * an ApiError.
 */
export interface PlansApi {
  /** The agent's plans, only those of thread `threadId` when given. */
  listPlans(agentId: string, threadId?: string): Promise<PlanListItem[]>;
  /** One plan in full. */
  getPlan(planId: string): Promise<PlanDetail>;
  /** Approves the plan at `version`; 409 `plan_changed` when it changed since. */
  approvePlan(planId: string, version: string): Promise<PlanDetail>;
  /** Clears risk flags of the plan at `version`; 409 `plan_changed` when it changed since. */
  clearPlanRisk(planId: string, flags: PlanRiskFlag[], version: string): Promise<PlanDetail>;
  /** Acknowledges a finding of the plan. */
  acknowledgeFinding(planId: string, findingId: string): Promise<PlanDetail>;
  /** Approves and rejects pending check proposals by hash; answers the fresh checks. */
  decideChecks(planId: string, body: DecideChecksBody): Promise<PlanChecksView>;
  /**
   * Approves or keeps out the repository file's standards by the hash the user saw; 409
   * `standards_changed` when the file changed since, 404 `standards_none`.
   */
  decideStandards(planId: string, body: DecideRepoStandardsBody): Promise<PlanDetail>;
  /** Changes `enabled` or `paths` of an approved check; 404 `check_unknown` for an unknown id. */
  setCheck(planId: string, checkId: string, body: SetCheckBody): Promise<PlanChecksView>;
  /** Removes an approved check; 404 `check_unknown` for an unknown id. */
  removeCheck(planId: string, checkId: string): Promise<PlanChecksView>;
  /** Says whether the plan's repository has no checks. */
  setRepoChecks(planId: string, body: SetRepoChecksBody): Promise<PlanChecksView>;
  /**
   * Acknowledges the gate of `commit`; 409 `gate_not_waiting` or `gate_changed`, 404
   * `plan_not_found`.
   */
  acknowledgeGate(planId: string, commit: string): Promise<AckGateResult>;
  /** The gate switches of an agent. */
  getDevGate(agentId: string): Promise<DevGateView>;
  /**
   * Changes gate switches of an agent; 403 `step_up_required` when switching `require_gate` off.
   */
  setDevGate(agentId: string, body: SetDevGateBody): Promise<DevGateView>;
}

/** The three gate calls of {@link PlansApi}. */
export type GateCalls = Pick<PlansApi, 'acknowledgeGate' | 'getDevGate' | 'setDevGate'>;

/** The three gate calls; `plan` gives the URL of a plan. */
function gateCalls(config: ApiConfig, plan: (planId: string) => string): GateCalls {
  const devGate = (agentId: string): string =>
    `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/dev-gate`;
  return {
    acknowledgeGate: async (planId, commit) =>
      AckGateResult.parse(
        await send(config, `${plan(planId)}/gate/acknowledge`, AckGateBody.parse({ commit })),
      ),
    getDevGate: async (agentId) => DevGateView.parse(await send(config, devGate(agentId))),
    setDevGate: async (agentId, body) =>
      DevGateView.parse(await send(config, devGate(agentId), SetDevGateBody.parse(body), 'PUT')),
  };
}

type ChecksApi = Pick<PlansApi, 'decideChecks' | 'setCheck' | 'removeCheck' | 'setRepoChecks'>;

/** The four check calls; `plan` gives the URL of a plan. */
function checksApi(config: ApiConfig, plan: (planId: string) => string): ChecksApi {
  const checks = async (url: string, body: unknown, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE') =>
    PlanChecksView.parse(await send(config, url, body, method));
  const one = (planId: string, checkId: string): string =>
    `${plan(planId)}/checks/${encodeURIComponent(checkId)}`;
  return {
    decideChecks: (planId, body) =>
      checks(`${plan(planId)}/checks/decision`, DecideChecksBody.parse(body), 'POST'),
    setCheck: (planId, checkId, body) =>
      checks(one(planId, checkId), SetCheckBody.parse(body), 'PATCH'),
    removeCheck: (planId, checkId) => checks(one(planId, checkId), undefined, 'DELETE'),
    setRepoChecks: (planId, body) =>
      checks(`${plan(planId)}/checks/setting`, SetRepoChecksBody.parse(body), 'PUT'),
  };
}

/**
 * Builds the plans client; responses are validated against the contract schemas.
 * @param config - base URLs and token getter.
 * @returns the client.
 */
export function plansApi(config: ApiConfig): PlansApi {
  const plan = (planId: string): string =>
    `${config.apiUrl}/v1/plans/${encodeURIComponent(planId)}`;
  const detail = async (url: string, body?: unknown): Promise<PlanDetail> =>
    PlanDetail.parse(await send(config, url, body));
  return {
    listPlans: async (agentId, threadId) => {
      const base = `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/plans`;
      return PlanList.parse(await send(config, withQuery(base, { thread: threadId }))).plans;
    },
    getPlan: (planId) => detail(plan(planId)),
    approvePlan: (planId, version) =>
      detail(`${plan(planId)}/approve`, ApprovePlanBody.parse({ version })),
    clearPlanRisk: (planId, flags, version) =>
      detail(`${plan(planId)}/risk/clear`, ClearPlanRiskBody.parse({ flags, version })),
    acknowledgeFinding: (planId, findingId) =>
      detail(`${plan(planId)}/findings/${encodeURIComponent(findingId)}/acknowledge`, {}),
    decideStandards: (planId, body) =>
      detail(`${plan(planId)}/standards/decide`, DecideRepoStandardsBody.parse(body)),
    ...checksApi(config, plan),
    ...gateCalls(config, plan),
  };
}
