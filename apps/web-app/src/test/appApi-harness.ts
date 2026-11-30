import type { Agent } from '../api';
import { BUILTIN_SETUPS } from '@magnet/api-contract/setups';

const NO_LIMITS = { daily_usd_micros: null, monthly_usd_micros: null };

/** A budget never saved, with no default: what GET /v1/agents/:id/budget returns for a new agent. */
export const NO_BUDGET = {
  ...NO_LIMITS,
  ...{ source: 'none', effective: NO_LIMITS, timezone: 'UTC', version: 0 },
  ...{ spent_today_usd_micros: 0, spent_month_usd_micros: 0 },
  ...{ estimated_today_usd_micros: 0, estimated_month_usd_micros: 0, cost_complete: true },
};

/** A thread with no history: the latest page of GET /v1/threads/:id/events is empty. */
export const NO_HISTORY = { events: [], prevBefore: null, openTasks: [] };

/** A default never saved, with no deployment default. */
const NO_BUDGET_DEFAULT = { ...NO_LIMITS, version: 0, saved: false, deployment: NO_LIMITS };

/**
 * A full api stub for `<App>` with every method mocked; reads resolve empty.
 * @param agents - the agents `listAgents` resolves.
 * @param defaultAgentId - the default agent `getMe` reports.
 * @returns the api object.
 */
export function makeApi(agents: Agent[], defaultAgentId: string | null = null) {
  return {
    getMe: jest.fn().mockResolvedValue({ userId: 'U', username: 'sam', defaultAgentId }),
    listAgents: jest.fn().mockResolvedValue({ agents, nextPageToken: null }),
    getThreadEvents: jest.fn(),
    getLatestThreadEvents: jest.fn().mockResolvedValue(NO_HISTORY),
    getThreadEventsBefore: jest.fn().mockResolvedValue({ events: [], prevBefore: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    decideApproval: jest.fn(),
    listSubAgents: jest.fn().mockResolvedValue({ sub_agents: [] }),
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    putProviderApiKey: jest.fn(),
    startProviderSubscription: jest.fn(),
    completeProviderSubscription: jest.fn(),
    disconnectProvider: jest.fn(),
    getModelRouting: jest
      .fn()
      .mockResolvedValue({ tiers: {}, decider: null, allow_stronger: false, version: 0 }),
    putModelRouting: jest.fn(),
    listDecisionProviders: jest.fn().mockResolvedValue({ providers: [] }),
    listDecisionModels: jest.fn().mockResolvedValue({ models: [] }),
    putTypeSafeKey: jest.fn(),
    deleteTypeSafeKey: jest.fn(),
    setAuthMode: jest.fn(),
    previewChannelLink: jest.fn(),
    confirmChannelLink: jest.fn(),
    unlinkChannelIdentity: jest.fn(),
    setDefaultChannelIdentity: jest.fn(),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
    setAgentModel: jest.fn(),
    getAgent: jest.fn(),
    listAllRoutines: jest.fn().mockResolvedValue([]),
    listRoutines: jest.fn(),
    setRoutineEnabled: jest.fn(),
    createRoutine: jest.fn(),
    updateRoutine: jest.fn(),
    deleteRoutine: jest.fn(),
    listRoutineRuns: jest.fn(),
    listAgentRooms: jest.fn().mockResolvedValue([]),
    getDeliveryRoom: jest.fn(),
    getNotificationPrefs: jest.fn().mockResolvedValue({
      ...{ quietStartMin: null, quietEndMin: null },
      ...{ timezone: 'UTC', batchWindowSecs: 300 },
    }),
    putNotificationPrefs: jest.fn(),
    createAgent: jest.fn(),
    listRooms: jest.fn().mockResolvedValue({ rooms: [], nextPageToken: '' }),
    getRoom: jest.fn(),
    createRoom: jest.fn(),
    updateRoom: jest.fn(),
    putRoomMember: jest.fn(),
    removeRoomMember: jest.fn(),
    deleteRoom: jest.fn(),
    pauseRoom: jest.fn(),
    resumeRoomPause: jest.fn(),
    deleteAgentPermanently: jest.fn(),
    bootstrapAgent: jest.fn(),
    getAgentDetail: jest.fn().mockResolvedValue({ effective_model: null }),
    getAgentUsage: jest.fn().mockResolvedValue({ totals: { calls: 0 }, by_model: [] }),
    getAgentBudget: jest.fn().mockResolvedValue(NO_BUDGET),
    putAgentBudget: jest.fn(),
    deleteAgentBudget: jest.fn(),
    getAgentBudgetDefault: jest.fn().mockResolvedValue(NO_BUDGET_DEFAULT),
    putAgentBudgetDefault: jest.fn(),
    deleteAgentBudgetDefault: jest.fn(),
    getAgentTools: jest.fn().mockResolvedValue({ version: 1, tools: [] }),
    updateAgentProfile: jest.fn(),
    archiveAgent: jest.fn(),
    unarchiveAgent: jest.fn(),
    renameAgentHandle: jest.fn(),
    setDefaultAgent: jest.fn(),
    putAgentTools: jest.fn(),
    getAgentDelegates: jest
      .fn()
      .mockResolvedValue({ agent_id: 'A', version: 1, can_delegate_to: [] }),
    putAgentDelegates: jest.fn(),
    listAgentSkills: jest.fn().mockResolvedValue([]),
    getAgentSetup: jest.fn().mockResolvedValue({
      key: null,
      title: 'General',
      subAgents: true,
      added: [],
      pendingSkills: [],
      definitionVersion: 1,
    }),
    listSetups: jest.fn().mockResolvedValue([
      {
        key: 'general',
        builtin: true,
        title: 'General',
        description: BUILTIN_SETUPS[0].description,
        tools: [],
        skills: [],
        subAgents: true,
        adds: [],
      },
    ]),
    saveSetup: jest.fn(),
    deleteSetup: jest.fn(),
    previewSetup: jest.fn(),
    applySetup: jest.fn(),
    removeSetup: jest.fn(),
    setAgentSkill: jest.fn(),
    listPlans: jest.fn().mockResolvedValue([]),
    getPlan: jest.fn(),
    approvePlan: jest.fn(),
    clearPlanRisk: jest.fn(),
    acknowledgeFinding: jest.fn(),
    decideChecks: jest.fn(),
    setCheck: jest.fn(),
    removeCheck: jest.fn(),
    setRepoChecks: jest.fn(),
    acknowledgeGate: jest.fn(),
    getDevGate: jest.fn(),
    setDevGate: jest.fn(),
    decideStandards: jest.fn(),
    getRetrieval: jest.fn().mockResolvedValue(null),
    putRetrieval: jest.fn(),
    listPins: jest.fn().mockResolvedValue(null),
    createPin: jest.fn(),
    setPinTrusted: jest.fn(),
    refreshPin: jest.fn(),
    deletePin: jest.fn(),
  };
}
