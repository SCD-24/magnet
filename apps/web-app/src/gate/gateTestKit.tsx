import type { ReactNode } from 'react';
import { ApiError } from '../api';
import type { Bundle, GateApi, GateMode, OutboundAgent } from '../gateApi';
import { GateProvider } from './GateContext';

export const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const OTHER_AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
export const RUN = '01ARZ3NDEKTSV4RRFFQ69G5FAY';

/** What GET /v1/gate/outbound answers: a built-in with any site, a search, a connector. */
export const OUTBOUND: OutboundAgent[] = [
  {
    agentId: AGENT,
    handle: 'ada',
    tools: [
      { toolId: 'web_fetch', name: 'Web fetch', connector: false, hosts: [], anySite: true },
      {
        toolId: 'web_search',
        name: 'Web search',
        connector: false,
        hosts: ['api.search.brave.com'],
        anySite: false,
      },
      { toolId: 'crm', name: 'CRM', connector: true, hosts: ['api.crm.example'], anySite: false },
    ],
  },
];

export const BUNDLE: Bundle = {
  id: '6a1f7c1e-0000-4000-8000-000000000001',
  name: 'Sales sites',
  hosts: ['api.crm.example', 'docs.crm.example'],
  allowed: false,
};

const HTTP_NOT_FOUND = 404;

/** Native development is off unless a test says otherwise: the GET answers 404. */
function prApprovalFakes() {
  return {
    getPrApproval: jest.fn().mockRejectedValue(new ApiError(HTTP_NOT_FOUND, 'not_found')),
    putPrApproval: jest.fn().mockResolvedValue({ open_pr: 'ask', merge_pr: null }),
    getDevSettings: jest.fn().mockResolvedValue({ follow_up: true, follow_up_days: 7 }),
    putDevSettings: jest.fn().mockResolvedValue({ follow_up: true, follow_up_days: 7 }),
  };
}

const allowFakes = () => ({
  addAllow: jest.fn().mockResolvedValue({}),
  removeAllow: jest.fn().mockResolvedValue(undefined),
});

/** A GateApi fake in `mode`, every call a jest mock. */
export function fakeGate(
  mode: GateMode,
  skipAll = false,
  overrideAgentIds: string[] = [],
  skipAllAgentIds: string[] = [],
) {
  return {
    status: jest.fn().mockResolvedValue({ mode, skipAll, overrideAgentIds, skipAllAgentIds }),
    outbound: jest.fn().mockResolvedValue({ agents: OUTBOUND }),
    setSkipAll: jest.fn().mockResolvedValue({ enabled: true }),
    setAgentSkipAll: jest.fn().mockResolvedValue({ enabled: true }),
    setOverride: jest.fn().mockResolvedValue({ enabled: true }),
    listAllow: jest.fn().mockResolvedValue({ entries: [] }),
    ...allowFakes(),
    listBundles: jest.fn().mockResolvedValue({ bundles: [] }),
    addBundle: jest.fn().mockResolvedValue(BUNDLE),
    addBundleFromTemplate: jest.fn().mockResolvedValue(BUNDLE),
    editBundle: jest.fn().mockResolvedValue(BUNDLE),
    removeBundle: jest.fn().mockResolvedValue(undefined),
    setBundleAllowed: jest.fn().mockResolvedValue(BUNDLE),
    taskRun: jest.fn().mockResolvedValue({ runId: RUN, agentId: AGENT, open: true }),
    grantRun: jest.fn().mockResolvedValue({ agentId: AGENT, runId: RUN, hosts: [] }),
    ...prApprovalFakes(),
  } satisfies GateApi;
}

/** Renders `children` under a provider reading `gate`. */
export function withGate(gate: GateApi | undefined, children: ReactNode) {
  return <GateProvider gate={gate}>{children}</GateProvider>;
}
