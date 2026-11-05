import { create } from '@bufbuild/protobuf';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import { fakePool as sharedFakePool } from '@magnet/db/testing';
import { createActivities } from './index.js';
import type { ActivityDeps, GenerateRequest, GenerateResult } from './index.js';
import type { ComputerClient } from '../computer/client.js';
import type { ProposeInput } from '../guard/client.js';

export const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const tool: AgentTool = {
  modelName: 'echo',
  toolRef: 'echo@1:run',
  toolId: 't',
  version: 1,
  action: 'run',
  description: 'echoes',
  inputSchema: { type: 'object' },
  destination: 'dest',
  credentialHandle: 'cred',
};
export const base: RunAgentStepInput = {
  taskId: ID,
  userId: ID,
  agentId: ID,
  threadId: ID,
  userText: 'hi',
  instructions: 'x',
  modelClass: 'coordinator',
  context: { turns: [], memoryItems: [] },
  tools: [tool],
  definitionVersion: '3',
};

export const textRes = (text: string): GenerateResult => ({
  text,
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'end_turn',
});
export const useRes = (...names: string[]): GenerateResult => ({
  text: '',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'tool_use',
  blocks: names.map((name, i) => ({
    block: { case: 'toolUse', value: { id: `u${i}`, name, inputJson: '{"a":1}' } },
  })),
});

const turnHandler = (sql: string): unknown[] =>
  sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'agent' }] : [];

/** Shared fake pool whose `INSERT INTO history.interaction_turn` answers a row, as the activities expect. */
export function fakePool() {
  const { pool, calls } = sharedFakePool({ handler: turnHandler });
  return { pool, queries: calls };
}

export type OutcomeInit = MessageInitShape<typeof ActionOutcomeSchema>;

/** A harness response: a model reply, or an error the gateway call fails with. */
export type Response = GenerateResult | Error;

/** Deps to override, plus what the fake Guard answers GetGateMode with (default `off`). */
export type HarnessExtra = Partial<ActivityDeps> & { gateMode?: () => Promise<string> };

export function harness(
  responses: Response[],
  outcomes: (OutcomeInit | Error)[],
  computer?: ComputerClient,
  { gateMode = () => Promise.resolve('off'), ...extra }: HarnessExtra = {},
) {
  const { pool, queries } = fakePool();
  const requests: GenerateRequest[] = [];
  const proposed: ProposeInput[] = [];
  let m = 0;
  let g = 0;
  let r = 0;
  const acts = createActivities({
    pool,
    newRequestId: () => `req${r++}`,
    model: {
      generate: (req) => {
        requests.push(structuredClone(req));
        const res = responses[Math.min(m++, responses.length - 1)] as Response;
        return res instanceof Error ? Promise.reject(res) : Promise.resolve(res);
      },
    },
    ...(computer === undefined ? {} : { computerClient: computer }),
    guardClientFor: () => ({
      proposeAction: (i) => {
        proposed.push(i);
        const o = outcomes[Math.min(g++, outcomes.length - 1)] ?? { outcome: Outcome.ALLOW };
        if (o instanceof Error) return Promise.reject(o);
        return Promise.resolve(create(ActionOutcomeSchema, o));
      },
      getGateMode: gateMode,
    }),
    // Last, so a test can replace (or unset) the default Guard client.
    ...extra,
  });
  return { acts, queries, requests, proposed };
}

export const allow = (text: string): OutcomeInit => ({
  outcome: Outcome.ALLOW,
  result: new TextEncoder().encode(text),
});
/** A real ALLOW for a runtime tool: the Guard also returns a decision id and an execution token. */
export const decided = (text: string): OutcomeInit => ({
  ...allow(text),
  decisionId: 'dec1',
  executionToken: 'tok1',
});
export const ask = (approvalId: string): OutcomeInit => ({ outcome: Outcome.ASK, approvalId });
