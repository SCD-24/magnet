import {
  ApprovePlanBody,
  ClearPlanRiskBody,
  PlanDetail,
  PlanList,
  type PlanListItem,
} from '@magnet/api-contract/plan-view';
import type { PlanRiskFlag } from '@magnet/api-contract/plan';
import { send, withQuery, type ApiConfig } from '../api';

export type { PlanDetail, PlanListItem, PlanRiskFlag };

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
  };
}
