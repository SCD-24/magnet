import type { Agent } from '../api';
import { BUILTIN_SETUPS } from '@magnet/api-contract/setups';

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
    resumeRoomPause: jest.fn(),
    deleteAgentPermanently: jest.fn(),
    bootstrapAgent: jest.fn(),
    getAgentDetail: jest.fn().mockResolvedValue({ effective_model: null }),
    getAgentUsage: jest.fn().mockResolvedValue({ totals: { calls: 0 }, by_model: [] }),
    getAgentTools: jest.fn().mockResolvedValue({ version: 1, tools: [] }),
    updateAgentProfile: jest.fn(),
    archiveAgent: jest.fn(),
    unarchiveAgent: jest.fn(),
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
  };
}
