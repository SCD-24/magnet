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

const AckGateResult = z.object({
  state: z.string(),
  commit: z.string(),
  acked_at: z.string().nullable(),
});
export type AckGateResult = z.infer<typeof AckGateResult>;

export type { DevGateView, PlanChecksView, PlanDetail, PlanListItem, PlanRiskFlag, SetDevGateBody };

export interface PlansApi {
  listPlans(agentId: string, threadId?: string): Promise<PlanListItem[]>;
  getPlan(planId: string): Promise<PlanDetail>;
  approvePlan(planId: string, version: string): Promise<PlanDetail>;
  clearPlanRisk(planId: string, flags: PlanRiskFlag[], version: string): Promise<PlanDetail>;
  acknowledgeFinding(planId: string, findingId: string): Promise<PlanDetail>;
  decideChecks(planId: string, body: DecideChecksBody): Promise<PlanChecksView>;
  decideStandards(planId: string, body: DecideRepoStandardsBody): Promise<PlanDetail>;
  setCheck(planId: string, checkId: string, body: SetCheckBody): Promise<PlanChecksView>;
  removeCheck(planId: string, checkId: string): Promise<PlanChecksView>;
  setRepoChecks(planId: string, body: SetRepoChecksBody): Promise<PlanChecksView>;
  acknowledgeGate(planId: string, commit: string): Promise<AckGateResult>;
  getDevGate(agentId: string): Promise<DevGateView>;
  setDevGate(agentId: string, body: SetDevGateBody): Promise<DevGateView>;
}

export type GateCalls = Pick<PlansApi, 'acknowledgeGate' | 'getDevGate' | 'setDevGate'>;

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
