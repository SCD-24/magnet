import type { ServerResponse } from 'node:http';
import { Code } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { CreateAgentRequest, DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import type { AgentToolGrant } from '@magnet/api-contract';
import { DEV_SKILL_KEYS } from '@magnet/api-contract/skills';
import type { ToolAdmin } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupSkillsWritten, startingPoint } from './agent-create-start.js';
import {
  AGENT,
  admin,
  createAgent,
  getDefinition,
  installHarness,
  post,
  reject,
  resolveHandle,
  sentSpec,
  start,
  USER,
} from './agent-create-harness.js';

/** A saved setup key as setups-store makes it: `custom-` and a lowercase ULID. */
const SAVED = `custom-${ulid().toLowerCase()}`;
const TEMPLATE = `custom-${ulid()}`;
const MAIL = ulid();
const CONN = ulid();
const SKILL = 'mail-triage';
const HIDDEN = DEV_SKILL_KEYS[0] ?? '';
const SETUP_TOOLS: AgentToolGrant[] = [
  { tool_id: 'web_search', version: 1, actions: ['search'] },
  { tool_id: MAIL, version: 2, actions: ['read', 'send'] },
];
const ADDED = SETUP_TOOLS.map((t) => ({ tool_id: t.tool_id, actions: t.actions }));
/** The caller's defaults: DEFAULT_AGENT_TOOLS without web_search, which the caller excluded. */
const DEFAULTS = DEFAULT_AGENT_TOOLS.filter((t) => t.tool_id !== 'web_search');
const RISKS: Record<string, Record<string, string>> = {
  web_search: { search: 'read' },
  [MAIL]: { read: 'read', send: 'write-reversible' },
};

let setupKey: string;
let lockFailures = 0;
let writtenSkills: string[] = [];
let savedSkills: string[] = [];
let writeEnabled = true;
let setupReadFails = false;

const rows = (r: object[]) => Promise.resolve({ rows: r, rowCount: r.length });
const templateRow = () => ({
  key: TEMPLATE,
  builtin: false,
  title: 'Mailer',
  description: 'Sends mail.',
  instructions: 'You send mail.',
  setup_key: setupKey,
});
const setupRow = { key: SAVED, title: 'Mail', description: '', tools: SETUP_TOOLS };

/** The caller's tool preferences, one custom template, one saved setup and skill-row writes. */
function query(sql: string, p: unknown[] = []) {
  if (sql.startsWith('SELECT tool_id, include_in_new_agents')) {
    return rows([{ tool_id: 'web_search', include_in_new_agents: false }]);
  }
  if (sql.includes('FROM runtime.user_agent_templates')) {
    return rows(p[0] === TEMPLATE ? [templateRow()] : []);
  }
  if (sql.includes('FROM runtime.user_setup')) {
    if (setupReadFails) return reject(Code.Unavailable);
    return rows(p[0] === SAVED ? [{ ...setupRow, skills: savedSkills, sub_agents: false }] : []);
  }
  if (sql.includes("'agent-setup:'") && lockFailures > 0) {
    lockFailures -= 1;
    return Promise.reject(new Error('connection lost'));
  }
  if (sql.startsWith('INSERT INTO runtime.skill_setting'))
    writtenSkills.push(...(p[2] as string[]));
  return rows([]);
}
const pool = {
  connect: () => Promise.resolve({ query, release: vi.fn() }),
} as unknown as pg.Pool;

const getTool = vi.fn((r: { toolId: string; version: number }) =>
  Promise.resolve({
    kind: 'mcp',
    status: 'approved',
    lintStatus: 'passed',
    riskClasses: RISKS[r.toolId] ?? {},
  }),
);
const listMcpServers = vi.fn(() =>
  Promise.resolve({
    servers: [{ listedId: 'mail', credentialHandle: `conn.${CONN}`, tools: [{ toolId: MAIL }] }],
  }),
);
const listConnections = vi.fn(() => Promise.resolve({ connections: [{ id: CONN, writeEnabled }] }));
const toolAdmin = { getTool, listMcpServers, listConnections } as unknown as Client<
  typeof ToolAdmin
>;
const logger = createLogger('test', 'silent');
const warn = vi.spyOn(logger, 'warn');

installHarness({ pool, toolAdmin, nativeDevelopment: false, logger });

beforeEach(() => {
  setupKey = SAVED;
  lockFailures = 0;
  writtenSkills = [];
  savedSkills = [SKILL];
  writeEnabled = true;
  setupReadFails = false;
  getTool.mockClear();
  warn.mockClear();
  const created = () => createAgent.mock.calls[0]?.[0] as { specJson: Uint8Array };
  getDefinition.mockImplementation(() =>
    Promise.resolve({ version: 1, specJson: created().specJson }),
  );
});

const create = () => post({ handle: 'alice-mail', title: 'Alice', template: TEMPLATE });

describe('POST /v1/agents from a template with a setup', () => {
  it('adds the saved setup over the defaults, records spec.setup and writes its skills', async () => {
    const res = await create();
    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty('warning');
    expect(sentSpec()).toMatchObject({
      tools: [...DEFAULTS, ...SETUP_TOOLS],
      setup: { key: SAVED, sub_agents: false, added: ADDED },
    });
    expect(getTool.mock.calls.map(([r]) => r.toolId)).toEqual(['web_search', MAIL]);
    expect(writtenSkills).toEqual([SKILL]);
  });

  it.each([
    ['an unlisted built-in', 'developer'],
    ['an unknown saved setup', `custom-${ulid().toLowerCase()}`],
    ['General', 'general'],
  ])('falls back to General for %s', async (_, key) => {
    setupKey = key;
    expect((await create()).status).toBe(201);
    expect(sentSpec()).not.toHaveProperty('setup');
    expect((sentSpec() as { tools: unknown }).tools).toEqual(DEFAULTS);
    expect(getTool).not.toHaveBeenCalled();
    expect(writtenSkills).toEqual([]);
  });

  describe('the skill-row write by the nativeDevelopment flag', () => {
    let flagOn: HttpServer;
    beforeAll(async () => {
      flagOn = await start(true, true, { pool, toolAdmin, nativeDevelopment: true, logger });
    });
    afterAll(() => flagOn.close());

    it.each([
      ['off', false, [SKILL]],
      ['on', true, [HIDDEN, SKILL]],
    ])('writes, with the flag %s, only the listed skill keys', async (_, flag, written) => {
      savedSkills = [HIDDEN, SKILL];
      const origin = flag ? `http://127.0.0.1:${flagOn.port}` : undefined;
      const body = { handle: 'alice-mail', title: 'Alice', template: TEMPLATE };
      const res = await post(body, {}, origin);
      expect(res.status).toBe(201);
      expect(writtenSkills).toEqual(written);
    });
  });

  it('retries a failed skill-row write once', async () => {
    lockFailures = 1;
    const res = await create();
    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty('warning');
    expect(writtenSkills).toEqual([SKILL]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers 201 with a warning when the skill-row write fails twice', async () => {
    lockFailures = 2;
    const res = await create();
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: AGENT, warning: 'setup_skills_failed' });
    expect(writtenSkills).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('answers 422 when the setup adds a write on a connection whose write is off', async () => {
    writeEnabled = false;
    const res = await create();
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('connection_write_not_enabled');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('answers 503 setups_unavailable when the setup read fails', async () => {
    setupReadFails = true;
    const res = await create();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe('setups_unavailable');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('answers 503 tool_registry_unavailable when the setup adds grants without a tool registry', async () => {
    const bare = await start(true, true, { pool, nativeDevelopment: false, logger });
    try {
      const res = await post(
        { handle: 'alice-mail', title: 'Alice', template: TEMPLATE },
        {},
        `http://127.0.0.1:${bare.port}`,
      );
      expect(res.status).toBe(503);
      expect(((await res.json()) as { code: string }).code).toBe('tool_registry_unavailable');
      expect(createAgent).not.toHaveBeenCalled();
    } finally {
      await bare.close();
    }
  });
});

describe('a create replayed under the same Idempotency-Key with a setup', () => {
  const replay = () => {
    createAgent.mockImplementation(() => reject(Code.AlreadyExists));
    resolveHandle.mockResolvedValue({ agentId: AGENT, redirected: false });
    return post(
      { handle: 'alice-mail', title: 'Alice', template: TEMPLATE },
      { 'idempotency-key': 'k1' },
    );
  };

  it('writes the setup skill rows and answers 200 without a warning', async () => {
    const res = await replay();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ id: AGENT });
    expect(json).not.toHaveProperty('warning');
    expect(writtenSkills).toEqual([SKILL]);
  });

  it('leaves a hidden skill key of the saved setup off', async () => {
    savedSkills = [HIDDEN, SKILL];
    expect((await replay()).status).toBe(200);
    expect(writtenSkills).toEqual([SKILL]);
  });

  it('answers 200 with a warning when the row write fails', async () => {
    lockFailures = 2;
    const res = await replay();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: AGENT, warning: 'setup_skills_failed' });
    expect(writtenSkills).toEqual([]);
  });
});

describe('a new agent without a pool', () => {
  it('starts with General and writes no skill rows', async () => {
    const req = CreateAgentRequest.parse({ handle: 'alice-dev', role: 'dev' });
    const deps = { nativeDevelopment: true, toolAdmin };
    const start = await startingPoint(deps, USER, req, {} as ServerResponse);
    expect(start).toMatchObject({ tools: undefined });
    expect(start).not.toHaveProperty('setup');
    expect(await setupSkillsWritten({ agentAdmin: admin, logger }, USER, AGENT)).toBe(false);
    expect(getDefinition).not.toHaveBeenCalled();
  });
});
