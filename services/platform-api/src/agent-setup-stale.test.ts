import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { BUILTIN_SKILL_KEYS } from '@magnet/api-contract/skills';
import { AgentSetupState, BUILTIN_SETUPS } from '@magnet/api-contract/setups';
import type { BuiltinSetup } from '@magnet/api-contract/setups';
import type { AgentAdmin, Agents } from '@magnet/guard-proto';
import { createLogger, sendError, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SetupDeps } from './setup-skill-rows.js';
import { dispatchSetups } from './setups.js';

const USER = ulid();
const AGENT = ulid();
const [SKILL, OLD_SKILL, USER_SKILL] = BUILTIN_SKILL_KEYS as unknown as [string, string, string];
const START_VERSION = 3;

/** Adds no tools and switches on SKILL. */
const DEV: BuiltinSetup = {
  key: 'dev',
  title: 'Development',
  description: 'Write and run code.',
  tools: [],
  skills: [SKILL],
  settings: { subAgents: true },
  listed: 'always',
};

interface SkillRow {
  agent_id: string | null;
  skill_key: string;
  enabled: boolean;
  source: 'user' | 'setup';
}
interface Spec {
  tools: { tool_id: string; version: number; actions: string[] }[];
  setup?: { key: string; sub_agents: boolean; added: { tool_id: string; actions: string[] }[] };
}
interface SetupReq {
  tools: { toolId: string; version: number; actions: string[] }[];
  setup?: { key: string; subAgents: boolean; added: { toolId: string; actions: string[] }[] };
}

let skillRows: SkillRow[] = [];
let active: { version: number; spec: Spec };

const row = (key: string, source: SkillRow['source'], agentId: string | null = AGENT) => {
  return { agent_id: agentId, skill_key: key, enabled: true, source };
};

/** In-memory runtime.skill_setting of one user; other statements get no rows. */
const query = vi.fn((sql: string, p: unknown[] = []) => {
  if (sql.startsWith('SELECT agent_id, skill_key')) {
    return Promise.resolve({ rows: skillRows, rowCount: skillRows.length });
  }
  if (sql.startsWith('DELETE FROM runtime.skill_setting')) {
    skillRows = skillRows.filter((r) => !(r.agent_id === p[1] && r.source === 'setup'));
  }
  return Promise.resolve({ rows: [], rowCount: 0 });
});
const pool = { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;

const getAgent = vi.fn(() =>
  Promise.resolve({ id: AGENT, handle: 'ada', status: 'active', spawnDisabled: false }),
);
const getDefinition = vi.fn(() =>
  Promise.resolve({
    version: active.version,
    specJson: new TextEncoder().encode(JSON.stringify(active.spec)),
  }),
);
/** The registry's SetAgentSetup: spec.tools and spec.setup replaced. */
const setAgentSetup = vi.fn((r: SetupReq) => {
  const tools = r.tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const added = r.setup?.added.map((a) => ({ tool_id: a.toolId, actions: a.actions })) ?? [];
  const setup = r.setup && { key: r.setup.key, sub_agents: r.setup.subAgents, added };
  active = { version: active.version + 1, spec: { tools, ...(setup ? { setup } : {}) } };
  return Promise.resolve({ definition: { version: active.version }, changed: true });
});

const deps: SetupDeps = {
  pool,
  agents: { getAgent } as unknown as Client<typeof Agents>,
  agentAdmin: { getDefinition, setAgentSetup } as unknown as Client<typeof AgentAdmin>,
  builtinSetups: [...BUILTIN_SETUPS, DEV],
};
let server: HttpServer;

function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  return (
    dispatchSetups(deps, USER, req, path, res) ?? Promise.resolve(sendError(res, 404, 'x', 'x'))
  );
}

async function call(method: string, suffix = ''): Promise<[number, AgentSetupState]> {
  const res = await fetch(`http://127.0.0.1:${server.port}/v1/agents/${AGENT}/setup${suffix}`, {
    method,
  });
  return [res.status, AgentSetupState.parse(await res.json())];
}

beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  server = await startHttpServer({ service: 't', port: 0, host: '127.0.0.1', logger, handler });
});
afterAll(() => server.close());
beforeEach(() => {
  skillRows = [row(USER_SKILL, 'user', null), row(USER_SKILL, 'user')];
  active = { version: START_VERSION, spec: { tools: [] } };
  setAgentSetup.mockClear();
});

describe('GET /v1/agents/:id/setup staleSkills', () => {
  it('reports every setup row of the agent when no setup is recorded', async () => {
    skillRows.push(row(SKILL, 'setup'), row(OLD_SKILL, 'setup'));
    const [status, state] = await call('GET');
    expect(status).toBe(200);
    expect(state).toMatchObject({ key: null, staleSkills: [SKILL, OLD_SKILL] });
  });

  it('reports only the setup rows the recorded setup does not list', async () => {
    active.spec.setup = { key: 'dev', sub_agents: true, added: [] };
    skillRows.push(row(SKILL, 'setup'), row(OLD_SKILL, 'setup'));
    const [, state] = await call('GET');
    expect(state).toMatchObject({ key: 'dev', pendingSkills: [], staleSkills: [OLD_SKILL] });
  });

  it('answers [] when the agent holds no stale setup row', async () => {
    expect((await call('GET'))[1].staleSkills).toEqual([]);
  });
});

describe('DELETE /v1/agents/:id/setup with no setup recorded', () => {
  it('clears the stale setup rows and keeps the user rows', async () => {
    skillRows.push(row(OLD_SKILL, 'setup'));
    const userRows = skillRows.filter((r) => r.source === 'user');
    const [status, state] = await call('DELETE', `?expected_version=${START_VERSION}`);
    expect(status).toBe(200);
    expect(state).toMatchObject({ key: null, staleSkills: [] });
    expect(skillRows).toEqual(userRows);
  });
});
