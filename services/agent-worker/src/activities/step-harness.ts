import { create } from '@bufbuild/protobuf';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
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

export function fakePool() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      const rows = sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'agent' }] : [];
      return Promise.resolve({ rows });
    },
    release: () => undefined,
  };
  return { pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool, queries };
}

export type OutcomeInit = MessageInitShape<typeof ActionOutcomeSchema>;

/** A harness response: a model reply, or an error the gateway call fails with. */
export type Response = GenerateResult | Error;

export function harness(
  responses: Response[],
  outcomes: (OutcomeInit | Error)[],
  computer?: ComputerClient,
  extra: Partial<ActivityDeps> = {},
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
    ...extra,
    ...(computer === undefined ? {} : { computerClient: computer }),
    guardClientFor: () => ({
      proposeAction: (i) => {
        proposed.push(i);
        const o = outcomes[Math.min(g++, outcomes.length - 1)] ?? { outcome: Outcome.ALLOW };
        if (o instanceof Error) return Promise.reject(o);
        return Promise.resolve(create(ActionOutcomeSchema, o));
      },
    }),
  });
  return { acts, queries, requests, proposed };
}

export const allow = (text: string): OutcomeInit => ({
  outcome: Outcome.ALLOW,
  result: new TextEncoder().encode(text),
});
export const ask = (approvalId: string): OutcomeInit => ({ outcome: Outcome.ASK, approvalId });
