import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { DEFAULT_AGENT_TOOLS, FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import { PLAN_ACTION_NAMES, PLAN_TOOL_ID } from '@magnet/api-contract/plan';
import { DEV_SKILL_KEYS } from '@magnet/api-contract/skills';
import { AgentSetupState, SetupList, SetupPreview } from '@magnet/api-contract/setups';
import type { AgentAdmin, Agents, ToolAdmin } from '@magnet/guard-proto';
import { createLogger, sendError, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SetupDeps } from './setup-skill-rows.js';
import { dispatchSetups } from './setups.js';

const USER = ulid();
const AGENT = ulid();
const START_VERSION = 3;
const DEFAULTS = DEFAULT_AGENT_TOOLS.map((t) => ({ ...t, actions: [...t.actions] }));
const SAVED_KEY = `custom-${ulid().toLowerCase()}`;
const SAVED = {
  key: SAVED_KEY,
  title: 'Mine',
  description: '',
  tools: [{ tool_id: 'web_fetch', version: 1, actions: ['fetch'] }],
  skills: [],
  sub_agents: false,
};
const DEV_SKILLS = [...DEV_SKILL_KEYS];
/** What Developer adds over the default tools: run_job and the whole plan tool. */
const DEVELOPER_ADDS = [
  { tool_id: 'computer', actions: ['run_job'] },
  { tool_id: PLAN_TOOL_ID, actions: [...PLAN_ACTION_NAMES] },
];

interface SkillRow {
  agent_id: string | null;
  skill_key: string;
  enabled: boolean;
  source: 'user' | 'setup';
}
interface Grant {
  tool_id: string;
  version: number;
  actions: string[];
}
interface Spec {
  tools: Grant[];
  setup?: { key: string; sub_agents: boolean; added: { tool_id: string; actions: string[] }[] };
}

let skillRows: SkillRow[] = [];
let active: { version: number; spec: Spec };

/**
 * One user's runtime.user_setup (SAVED only) and runtime.skill_setting of AGENT; every other
 * statement (transaction control, tool defaults) gets no rows.
 */
function fakePool(): pg.Pool {
  const result = (rows: unknown[]) => Promise.resolve({ rows, rowCount: rows.length });
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    if (sql.startsWith('SELECT agent_id, skill_key')) return result(skillRows);
    if (sql.startsWith('SELECT key') && sql.includes('key = $1')) {
      return result(p[0] === SAVED_KEY ? [SAVED] : []);
    }
    if (sql.startsWith('SELECT key')) return result([SAVED]);
    if (sql.startsWith('DELETE FROM runtime.skill_setting')) {
      skillRows = skillRows.filter((r) => r.source !== 'setup');
    }
    if (sql.startsWith('INSERT INTO runtime.skill_setting')) {
      const held = new Set(skillRows.map((r) => r.skill_key));
      const keys = (p[2] as string[]).filter((k) => !held.has(k));
      skillRows.push(
        ...keys.map((k): SkillRow => {
          return { agent_id: AGENT, skill_key: k, enabled: true, source: 'setup' };
        }),
      );
    }
    return result([]);
  });
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

const getAgent = vi.fn((r: { agentId: string }) =>
  r.agentId === AGENT
    ? Promise.resolve({ id: AGENT, handle: 'ada', status: 'active', spawnDisabled: false })
    : Promise.reject(new ConnectError('nf', Code.NotFound)),
);
const getDefinition = vi.fn(() =>
  Promise.resolve({
    version: active.version,
    specJson: new TextEncoder().encode(JSON.stringify(active.spec)),
  }),
);
interface SetupReq {
  expectedVersion: number;
  tools: { toolId: string; version: number; actions: string[] }[];
  setup?: { key: string; subAgents: boolean; added: { toolId: string; actions: string[] }[] };
}
/** The registry's SetAgentSetup: a version check, then spec.tools and spec.setup replaced. */
const setAgentSetup = vi.fn((r: SetupReq) => {
  if (r.expectedVersion !== active.version) {
    return Promise.reject(new ConnectError('version_conflict', Code.Aborted));
  }
  const tools = r.tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const added = r.setup?.added.map((a) => ({ tool_id: a.toolId, actions: a.actions })) ?? [];
  const setup = r.setup && { key: r.setup.key, sub_agents: r.setup.subAgents, added };
  active = { version: active.version + 1, spec: { tools, ...(setup ? { setup } : {}) } };
  return Promise.resolve({ definition: { version: active.version }, changed: true });
});
/** The tool registry: the seeded first-party tools, approved, with their real actions. */
const getTool = vi.fn((r: { toolId: string }) => {
  const seed = FIRST_PARTY_TOOL_SEEDS.find((t) => t.id === r.toolId);
  if (seed === undefined) return Promise.reject(new ConnectError('nf', Code.NotFound));
  const tool = { kind: seed.kind, status: 'approved', lintStatus: 'passed' };
  return Promise.resolve({ ...tool, riskClasses: seed.riskClasses });
});
const listMcpServers = vi.fn(() => Promise.resolve({ servers: [] }));

const base: SetupDeps = {
  pool: fakePool(),
  agents: { getAgent } as unknown as Client<typeof Agents>,
  agentAdmin: { getDefinition, setAgentSetup } as unknown as Client<typeof AgentAdmin>,
  toolAdmin: { getTool, listMcpServers } as unknown as Client<typeof ToolAdmin>,
  nativeDevelopment: false,
};
const flagOn: SetupDeps = { ...base, nativeDevelopment: true };
let deps: SetupDeps = base;
let server: HttpServer;

function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  return (
    dispatchSetups(deps, USER, req, path, res) ?? Promise.resolve(sendError(res, 404, 'x', 'x'))
  );
}

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<[number, Record<string, unknown>]> {
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)];
}
const list = async () => SetupList.parse((await call('GET', '/v1/me/setups'))[1]).setups;
const preview = (key: string) => call('GET', `/v1/agents/${AGENT}/setup/preview?key=${key}`);
const put = (key: string) =>
  call('PUT', `/v1/agents/${AGENT}/setup`, { key, expected_version: active.version });

beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  server = await startHttpServer({ service: 't', port: 0, host: '127.0.0.1', logger, handler });
});
afterAll(() => server.close());
beforeEach(() => {
  deps = base;
  skillRows = [];
  active = { version: START_VERSION, spec: { tools: DEFAULTS.map((t) => ({ ...t })) } };
  setAgentSetup.mockClear();
});

describe('the built-in dev setups while NATIVE_DEVELOPMENT is off', () => {
  it('lists only General among the built-ins', async () => {
    expect((await list()).map((s) => s.key)).toEqual(['general', SAVED_KEY]);
  });

  it('answers 404 unknown_setup to a preview or apply of Developer or QA', async () => {
    const unknown = [404, expect.objectContaining({ code: 'unknown_setup' })];
    expect(await preview('developer')).toEqual(unknown);
    expect(await put('developer')).toEqual(unknown);
    expect(await put('qa')).toEqual(unknown);
    expect(setAgentSetup).not.toHaveBeenCalled();
  });
});

describe('the built-in dev setups while NATIVE_DEVELOPMENT is on', () => {
  beforeEach(() => {
    deps = flagOn;
  });

  it('lists General, Developer, QA, then the saved setups', async () => {
    const setups = await list();
    expect(setups.map((s) => s.key)).toEqual(['general', 'developer', 'qa', SAVED_KEY]);
    expect(setups[1]?.adds).toEqual(DEVELOPER_ADDS);
  });

  it('previews what Developer and QA add and the skills they switch on', async () => {
    const [status, body] = await preview('developer');
    expect(status).toBe(200);
    expect(SetupPreview.parse(body)).toMatchObject({
      adds: DEVELOPER_ADDS,
      removes: [],
      skillsOn: DEV_SKILLS,
      subAgents: true,
    });
    const qa = SetupPreview.parse((await preview('qa'))[1]);
    expect(qa.skillsOn).toEqual([
      'dev-setup',
      'dev-map',
      'dev-tests',
      'dev-debug',
      'dev-test-health',
    ]);
    expect(qa.adds).toEqual([
      { tool_id: 'computer', actions: ['run_job'] },
      { tool_id: PLAN_TOOL_ID, actions: ['show', 'note', 'decision', 'map'] },
    ]);
  });

  it('applies Developer with what the preview named, then removes exactly that', async () => {
    const adds = SetupPreview.parse((await preview('developer'))[1]).adds;
    const [status, body] = await put('developer');
    expect(status).toBe(200);
    expect(AgentSetupState.parse(body)).toMatchObject({ key: 'developer', added: adds });
    expect(setAgentSetup.mock.calls[0]?.[0].setup).toEqual({
      key: 'developer',
      subAgents: true,
      added: adds.map((a) => ({ toolId: a.tool_id, actions: a.actions })),
    });
    expect(skillRows).toEqual(
      DEV_SKILLS.map((k) => ({ agent_id: AGENT, skill_key: k, enabled: true, source: 'setup' })),
    );

    const removed = await call(
      'DELETE',
      `/v1/agents/${AGENT}/setup?expected_version=${active.version}`,
    );
    expect(removed[0]).toBe(200);
    expect(active.spec).toEqual({ tools: DEFAULTS });
    expect(skillRows).toEqual([]);
  });
});
