import {
  CreateAgentRequest,
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_IDS,
} from '@magnet/api-contract';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import { isSetupOnlyTool } from '@magnet/api-contract/setups';
import { TOOL_DISPLAY_NAMES, ToolCatalogList } from '@magnet/api-contract/tool-catalog';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admin,
  agents,
  body,
  createAgent,
  getAgent,
  padDefaultTools,
  registryAgent,
} from './agent-create-harness.js';
import { ensureFirstAgent } from './agent-bootstrap.js';
import type { BootstrapDeps } from './agent-bootstrap.js';
import { buildCreateSpec } from './agent-create.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';
import { effectiveToolGrants, userToolGrants } from './tool-defaults.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const MAX_BODY_BYTES = 1024;
const HTTP_BAD_GATEWAY = 502;
const USER = ulid();
const COMPUTER = 'computer';
const OK_RESULT = { rows: [], rowCount: 0 };

/** Switches of a {@link fakePool}: `down` makes every connect reject. */
interface PoolState {
  down: boolean;
}

/**
 * In-memory stand-in for runtime.user_tool_defaults behind a one-connection pool: answers the SQL
 * the code runs, and rejects a connect while its connection is checked out (where a real pool at
 * its limit would wait forever), so a nested second connection fails the test.
 */
function fakePool(store: Map<string, boolean>, state: PoolState = { down: false }): pg.Pool {
  let held = false;
  const release = () => {
    held = false;
  };
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT tool_id')) {
      const rows = [...store].map(([tool_id, v]) => ({ tool_id, include_in_new_agents: v }));
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    if (sql.includes('INSERT INTO runtime.user_tool_defaults')) {
      store.set(params[0] as string, params[1] as boolean);
    }
    if (sql.includes('DELETE FROM runtime.user_tool_defaults')) store.delete(params[0] as string);
    return Promise.resolve(OK_RESULT);
  });
  const connect = () => {
    if (state.down) return Promise.reject(new Error('database down'));
    if (held) return Promise.reject(new Error('second connection while one is held'));
    held = true;
    return Promise.resolve({ query, release });
  };
  return { connect } as unknown as pg.Pool;
}

describe('tool default routes', () => {
  const store = new Map<string, boolean>();
  const db: PoolState = { down: false };
  let server: HttpServer;
  let base: string;
  const call = (method: string, path: string, raw?: string): Promise<Response> =>
    fetch(`${base}/v1/me/tools${path}`, {
      method,
      headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
      ...(raw === undefined ? {} : { body: raw }),
    });
  const list = async (): Promise<ToolCatalogList> =>
    ToolCatalogList.parse(await (await call('GET', '')).json());
  const put = (id: string, value: unknown): Promise<Response> =>
    call('PUT', `/${id}`, JSON.stringify({ includeInNewAgents: value }));

  beforeAll(async () => {
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER }, USER),
        agents,
        agentAdmin: admin,
        pool: fakePool(store, db),
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.close());
  let undo = (): void => undefined;
  afterEach(() => {
    undo();
    undo = () => undefined;
  });
  beforeEach(() => {
    store.clear();
    db.down = false;
    createAgent.mockReset().mockResolvedValue({ id: registryAgent.id });
    getAgent.mockReset().mockResolvedValue(registryAgent);
  });

  it('lists every first-party tool but the setup-only ones, in catalogue order', async () => {
    const { tools } = await list();
    expect(tools.map((t) => t.id)).toEqual(
      FIRST_PARTY_TOOL_IDS.filter((id) => !isSetupOnlyTool(id)),
    );
    for (const tool of tools) {
      const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === tool.id);
      const actions = Object.keys((seed?.schema['actions'] ?? {}) as object);
      expect(tool.actions.map((a) => a.name)).toEqual(actions);
      expect(tool.actions.map((a) => a.risk)).toEqual(actions.map((a) => seed?.riskClasses[a]));
      expect(tool.description).toBe(seed?.description);
      expect(tool.displayName).toBe(TOOL_DISPLAY_NAMES[tool.id as keyof typeof TOOL_DISPLAY_NAMES]);
      expect(tool.includeInNewAgents).toBe(tool.default);
      expect(tool.default).toBe(DEFAULT_AGENT_TOOLS.some((t) => t.tool_id === tool.id));
    }
    expect(tools[0]?.actions[0]?.description).toContain('Fetch a web page');
    expect(new Set(tools.map((t) => t.displayName)).size).toBe(tools.length);
  });

  it('stores a choice, reports it, and resets it on DELETE (idempotent)', async () => {
    const res = await put(COMPUTER, false);
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toMatchObject({
      id: COMPUTER,
      includeInNewAgents: false,
      default: true,
    });
    expect((await list()).tools.find((t) => t.id === COMPUTER)?.includeInNewAgents).toBe(false);
    expect((await call('DELETE', `/${COMPUTER}`)).status).toBe(HTTP_NO_CONTENT);
    expect((await call('DELETE', `/${COMPUTER}`)).status).toBe(HTTP_NO_CONTENT);
    expect((await list()).tools.find((t) => t.id === COMPUTER)?.includeInNewAgents).toBe(true);
  });

  it('answers 404 for an unknown tool and 400 for an invalid body', async () => {
    expect((await put('nope', true)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', '/nope')).status).toBe(HTTP_NOT_FOUND);
    const plan = await put('plan', true);
    expect(plan.status).toBe(HTTP_NOT_FOUND);
    expect(await plan.json()).toMatchObject({ code: 'unknown_tool' });
    expect((await call('DELETE', '/plan')).status).toBe(HTTP_NOT_FOUND);
    for (const raw of [
      '{}',
      '{"includeInNewAgents":"yes"}',
      '{"includeInNewAgents":true,"x":1}',
      'x',
    ]) {
      expect((await call('PUT', `/${COMPUTER}`, raw)).status).toBe(HTTP_BAD_REQUEST);
    }
    expect(store.size).toBe(0);
  });

  it('answers 413 payload_too_large for an oversized body', async () => {
    const res = await put(COMPUTER, 'x'.repeat(MAX_BODY_BYTES));
    expect(res.status).toBe(HTTP_PAYLOAD_TOO_LARGE);
    expect(await res.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
    expect(store.size).toBe(0);
  });

  it.each([
    ['ask_user', true, 119, HTTP_OK],
    ['ask_user', true, 120, HTTP_BAD_REQUEST],
    [COMPUTER, false, 130, HTTP_OK],
    [COMPUTER, true, 130, HTTP_OK],
    ['ask_user', true, 130, HTTP_BAD_REQUEST],
  ])('PUT %s=%s with %i starting actions answers %i', async (id, include, held, want) => {
    undo = padDefaultTools(held);
    const res = await put(id, include);
    expect(res.status).toBe(want);
    expect(store.get(id)).toBe(want === HTTP_OK ? include : undefined);
    if (want === HTTP_OK) return;
    const limit = 'new agents can start with at most 120 tool actions';
    expect(await res.json()).toEqual({
      code: 'too_many_actions',
      message: `${limit}; this change would give them ${held + 1}`,
    });
  });

  it.each([
    [120, HTTP_OK, 1],
    [121, HTTP_BAD_REQUEST, 0],
  ])('bootstrap with %i starting actions answers %i', async (held, want, creates) => {
    undo = padDefaultTools(held);
    vi.mocked(agents.listAgents).mockResolvedValue({ agents: [] } as never);
    const res = await fetch(`${base}/v1/agents:bootstrap`, {
      method: 'POST',
      headers: { authorization: 'Bearer good-a' },
    });
    expect(res.status).toBe(want);
    expect(await res.json()).toMatchObject(
      creates === 1 ? { status: 'created' } : { code: 'too_many_actions' },
    );
    expect(createAgent).toHaveBeenCalledTimes(creates);
  });

  it('POST /v1/agents starts the agent with only the included tools', async () => {
    await put(COMPUTER, false);
    const res = await fetch(`${base}/v1/agents`, {
      method: 'POST',
      headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(HTTP_CREATED);
    const sent = (createAgent.mock.calls[0]?.[0] as { specJson: Uint8Array }).specJson;
    const spec = JSON.parse(new TextDecoder().decode(sent)) as { tools: { tool_id: string }[] };
    expect(spec.tools.map((t) => t.tool_id)).toEqual(
      DEFAULT_AGENT_TOOLS.map((t) => t.tool_id).filter((id) => id !== COMPUTER),
    );
  });

  it('POST /v1/agents answers 502 and creates nothing when the preferences cannot be read', async () => {
    db.down = true;
    const res = await fetch(`${base}/v1/agents`, {
      method: 'POST',
      headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
    expect(await res.json()).toMatchObject({ code: 'tool_defaults_unavailable' });
    expect(createAgent).not.toHaveBeenCalled();
  });
});

describe('effective tool grants', () => {
  const parsed = CreateAgentRequest.parse(body);

  it('equals DEFAULT_AGENT_TOOLS with no preferences, as copies', async () => {
    expect(effectiveToolGrants(new Map())).toEqual(DEFAULT_AGENT_TOOLS);
    expect(effectiveToolGrants(new Map())[0]).not.toBe(DEFAULT_AGENT_TOOLS[0]);
    expect(await userToolGrants(fakePool(new Map()), USER)).toEqual(DEFAULT_AGENT_TOOLS);
    expect(buildCreateSpec(parsed, null).tools).toEqual(DEFAULT_AGENT_TOOLS);
  });

  it('drops excluded tools and gives an enabled non-default tool all its seed actions', () => {
    const noFiles = DEFAULT_AGENT_TOOLS.filter((t) => t.tool_id !== 'files');
    const grants = effectiveToolGrants(
      new Map([
        ['files', true],
        ['routines', false],
      ]),
      noFiles,
    );
    const files = grants.find((t) => t.tool_id === 'files');
    const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'files');
    expect(files?.actions).toEqual(Object.keys((seed?.schema['actions'] ?? {}) as object));
    expect(grants.some((t) => t.tool_id === 'routines')).toBe(false);
  });

  it('never adds a setup-only tool, even with a stored override for it', () => {
    const grants = effectiveToolGrants(new Map([['plan', true]]));
    expect(grants.some((t) => t.tool_id === 'plan')).toBe(false);
    expect(grants).toEqual(DEFAULT_AGENT_TOOLS);
  });

  it('adds ask_user for a user who switched it on, with its seed action, and not otherwise (#958)', () => {
    const on = effectiveToolGrants(new Map([['ask_user', true]]));
    expect(on.find((t) => t.tool_id === 'ask_user')).toEqual({
      tool_id: 'ask_user',
      version: 1,
      actions: ['ask'],
    });
    expect(effectiveToolGrants(new Map([['ask_user', false]]))).toEqual(DEFAULT_AGENT_TOOLS);
  });

  it('rejects when the preferences cannot be read, never silently using defaults', async () => {
    const pool = { connect: () => Promise.reject(new Error('down')) } as unknown as pg.Pool;
    await expect(userToolGrants(pool, USER)).rejects.toThrow('down');
  });

  it('lets an explicit tool list take precedence over the preferences', () => {
    const explicit = [{ tool_id: 'web_fetch', version: 1, actions: ['fetch'] }];
    expect(buildCreateSpec(parsed, null, explicit).tools).toEqual(explicit);
  });
});

describe('first-agent bootstrap', () => {
  it('creates the Assistant with the user effective tools on its one held connection', async () => {
    const store = new Map([['web_search', false]]);
    const pool = fakePool(store);
    const created = vi.fn().mockResolvedValue({ id: ulid() });
    const deps = {
      pool,
      agents: { listAgents: () => Promise.resolve({ agents: [] }) },
      agentAdmin: { createAgent: created },
    } as unknown as BootstrapDeps;
    const out = await ensureFirstAgent(deps, { userId: USER, username: 'ada' });
    expect(out.status).toBe('created');
    const sent = (created.mock.calls[0]?.[0] as { specJson: Uint8Array }).specJson;
    const spec = JSON.parse(new TextDecoder().decode(sent)) as { tools: { tool_id: string }[] };
    expect(spec.tools.map((t) => t.tool_id)).not.toContain('web_search');
    expect(spec.tools).toHaveLength(DEFAULT_AGENT_TOOLS.length - 1);
  });
});
