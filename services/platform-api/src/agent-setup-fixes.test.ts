import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { BUILTIN_SKILL_KEYS } from '@magnet/api-contract/skills';
import { BUILTIN_SETUPS, SetupPreview } from '@magnet/api-contract/setups';
import type { BuiltinSetup } from '@magnet/api-contract/setups';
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
const FILES = ulid();
const SHELL = ulid();
/** A tool the agent already holds that the registry reports revoked; no setup adds it. */
const OLD = ulid();
const [SKILL, USER_SKILL] = BUILTIN_SKILL_KEYS as unknown as [string, string];
const START_VERSION = 3;

const DEV: BuiltinSetup = {
  key: 'dev',
  title: 'Development',
  description: 'Write and run code.',
  tools: [
    { tool_id: FILES, version: 2, actions: ['read', 'write'] },
    { tool_id: SHELL, version: 1, actions: ['run'] },
  ],
  skills: [SKILL, USER_SKILL],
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
/** Registry status of each known tool; a tool missing here is unknown. */
const toolStatus = new Map<string, string>();

/** runtime.skill_setting reads answer `skillRows`; other statements get no rows. */
const query = vi.fn((sql: string) =>
  Promise.resolve(
    sql.startsWith('SELECT agent_id, skill_key')
      ? { rows: skillRows, rowCount: skillRows.length }
      : { rows: [], rowCount: 0 },
  ),
);
const pool = { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;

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
/** The registry's SetAgentSetup: spec.tools and spec.setup replaced. */
const setAgentSetup = vi.fn((r: SetupReq) => {
  const tools = r.tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const added = r.setup?.added.map((a) => ({ tool_id: a.toolId, actions: a.actions })) ?? [];
  const setup = r.setup && { key: r.setup.key, sub_agents: r.setup.subAgents, added };
  active = { version: active.version + 1, spec: { tools, ...(setup ? { setup } : {}) } };
  return Promise.resolve({ definition: { version: active.version }, changed: true });
});
const getTool = vi.fn((r: { toolId: string }) => {
  const status = toolStatus.get(r.toolId);
  return status === undefined
    ? Promise.reject(new ConnectError('unknown tool version', Code.NotFound))
    : Promise.resolve({
        kind: 'mcp',
        status,
        lintStatus: 'passed',
        riskClasses: { read: 'read', write: 'read', run: 'read' },
      });
});

const deps: SetupDeps = {
  pool,
  agents: { getAgent } as unknown as Client<typeof Agents>,
  agentAdmin: { getDefinition, setAgentSetup } as unknown as Client<typeof AgentAdmin>,
  toolAdmin: { getTool } as unknown as Client<typeof ToolAdmin>,
  nativeDevelopment: false,
  builtinSetups: [...BUILTIN_SETUPS, DEV],
};
let server: HttpServer;

function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  return (
    dispatchSetups(deps, USER, req, path, res) ?? Promise.resolve(sendError(res, 404, 'x', 'x'))
  );
}

async function call(method: string, suffix = '', body?: unknown): Promise<[number, unknown]> {
  const res = await fetch(`http://127.0.0.1:${server.port}/v1/agents/${AGENT}/setup${suffix}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return [res.status, (await res.json()) as unknown];
}
const putDev = () => call('PUT', '', { key: 'dev', expected_version: active.version });

beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  server = await startHttpServer({ service: 't', port: 0, host: '127.0.0.1', logger, handler });
});
afterAll(() => server.close());
beforeEach(() => {
  skillRows = [];
  toolStatus.clear();
  [FILES, SHELL].forEach((t) => toolStatus.set(t, 'approved'));
  toolStatus.set(OLD, 'revoked');
  active = {
    version: START_VERSION,
    spec: {
      tools: [
        { tool_id: FILES, version: 1, actions: ['read'] },
        { tool_id: OLD, version: 1, actions: ['read'] },
      ],
    },
  };
  setAgentSetup.mockClear();
  getTool.mockClear();
});

describe('GET /v1/agents/:id/setup/preview', () => {
  it('leaves a skill the user set on the agent out of skillsOn', async () => {
    skillRows.push({ agent_id: AGENT, skill_key: USER_SKILL, enabled: false, source: 'user' });
    const [status, body] = await call('GET', '/preview?key=dev');
    expect(status).toBe(200);
    expect(SetupPreview.parse(body)).toMatchObject({ skillsOn: [SKILL], skillsOff: [] });
  });
});

describe('PUT /v1/agents/:id/setup', () => {
  it('applies a setup while the agent holds an unrelated revoked grant', async () => {
    const [status, body] = await putDev();
    expect([status, body]).toEqual([200, expect.objectContaining({ key: 'dev' })]);
    expect(setAgentSetup).toHaveBeenCalledTimes(1);
    expect(getTool.mock.calls.map(([r]) => r.toolId)).not.toContain(OLD);
  });

  it('answers 422 when a grant the setup adds is not usable and writes nothing', async () => {
    toolStatus.set(SHELL, 'revoked');
    expect(await putDev()).toEqual([422, expect.objectContaining({ code: 'tool_not_approved' })]);
    expect(setAgentSetup).not.toHaveBeenCalled();
  });
});
