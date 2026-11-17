import { DEFAULT_INSTRUCTIONS } from '@magnet/api-contract/agent-defaults';
import {
  AgentTemplate,
  AgentTemplateList,
  BUILTIN_AGENT_TEMPLATES,
  BUILTIN_AGENT_TEMPLATE_KEYS,
  MAX_CUSTOM_TEMPLATES,
} from '@magnet/api-contract/agent-templates';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admin,
  agents,
  createAgent,
  getAgent,
  getDefinition,
  registryAgent,
  resolveHandle,
} from './agent-create-harness.js';
import { ensureFirstAgent } from './agent-bootstrap.js';
import type { BootstrapDeps } from './agent-bootstrap.js';
import { customHandleHint } from './agent-templates-store.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const USER = ulid();
const OK_RESULT = { rows: [], rowCount: 0 };
const TEXTS = { title: 'Reviewer', description: 'Reviews diffs.', instructions: 'Review it.' };
const OVERRIDE = { title: 'Dev+', description: '', instructions: 'Write Rust only.' };

interface Row {
  key: string;
  builtin: boolean;
  title: string;
  description: string;
  instructions: string;
  setup_key?: string | null;
  seq: number;
}

/**
 * In-memory stand-in for runtime.user_agent_templates (one user): answers the SQL the template
 * store runs by its distinctive clauses; every other statement (transaction control, tool
 * defaults) gets no rows.
 */
function fakePool(store: Map<string, Row>): pg.Pool {
  let seq = 0;
  const texts = (p: unknown[]) => ({
    title: p[1] as string,
    description: p[2] as string,
    instructions: p[3] as string,
    setup_key: (p[4] ?? null) as string | null,
  });
  const result = (rows: Row[]) => ({ rows, rowCount: rows.length });
  const sorted = () => [...store.values()].sort((a, b) => a.seq - b.seq);
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    const key = p[0] as string;
    if (sql.startsWith('SELECT key') && sql.includes('key = $1')) {
      return Promise.resolve(result(sorted().filter((r) => r.key === key)));
    }
    if (sql.startsWith('SELECT key')) return Promise.resolve(result(sorted()));
    if (sql.includes('count(*)')) {
      const n = sorted().filter((r) => !r.builtin).length;
      return Promise.resolve({ rows: [{ n }], rowCount: 1 });
    }
    if (sql.includes('INSERT INTO runtime.user_agent_templates')) {
      const builtin = sql.includes('ON CONFLICT');
      store.set(key, { key, builtin, ...texts(p), seq: ++seq });
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (sql.startsWith('UPDATE runtime.user_agent_templates')) {
      const row = store.get(key);
      if (row === undefined || row.builtin) return Promise.resolve(OK_RESULT);
      store.set(key, { ...row, ...texts(p), seq: ++seq });
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (sql.startsWith('DELETE FROM runtime.user_agent_templates') && sql.includes('key = $1')) {
      return Promise.resolve({ rows: [], rowCount: store.delete(key) ? 1 : 0 });
    }
    if (sql.startsWith('DELETE FROM runtime.user_agent_templates')) {
      for (const r of sorted()) if (r.builtin) store.delete(r.key);
    }
    return Promise.resolve(OK_RESULT);
  });
  const connect = () => Promise.resolve({ query, release: vi.fn() });
  return { connect } as unknown as pg.Pool;
}

const store = new Map<string, Row>();
let server: HttpServer;
let base: string;

const call = (method: string, path: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
const tpl = (path = ''): string => `/v1/me/agent-templates${path}`;
const list = async (): Promise<AgentTemplate[]> =>
  AgentTemplateList.parse(await (await call('GET', tpl())).json()).templates;
const addCustom = async (texts: object = TEXTS): Promise<AgentTemplate> =>
  AgentTemplate.parse(await (await call('POST', tpl(), texts)).json());
const sentSpec = (fn: { mock: { calls: unknown[][] } }): Record<string, unknown> =>
  JSON.parse(
    new TextDecoder().decode((fn.mock.calls[0]?.[0] as { specJson: Uint8Array }).specJson),
  ) as Record<string, unknown>;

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
      pool: fakePool(store),
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  store.clear();
  for (const fn of [getDefinition, resolveHandle]) fn.mockReset();
  createAgent.mockReset().mockResolvedValue({ id: registryAgent.id });
  getAgent.mockReset().mockResolvedValue(registryAgent);
});

describe('agent template routes', () => {
  it('lists the built-in definitions with their defaults', async () => {
    const templates = await list();
    expect(templates.map((t) => t.key)).toEqual([...BUILTIN_AGENT_TEMPLATE_KEYS]);
    expect(templates[0]).toEqual({
      ...BUILTIN_AGENT_TEMPLATES[0],
      builtin: true,
      customized: false,
    });
    expect(templates.map((t) => t.setupKey)).toEqual(
      BUILTIN_AGENT_TEMPLATES.map((t) => t.setupKey),
    );
    expect(templates.every((t) => t.builtin && !t.customized)).toBe(true);
  });

  it('overrides a built-in on PUT and resets it on DELETE (idempotent)', async () => {
    const res = await call('PUT', tpl('/dev'), OVERRIDE);
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toMatchObject({ key: 'dev', customized: true, ...OVERRIDE });
    expect((await list()).find((t) => t.key === 'dev')).toMatchObject(OVERRIDE);
    expect((await call('DELETE', tpl('/dev'))).status).toBe(HTTP_NO_CONTENT);
    expect((await call('DELETE', tpl('/dev'))).status).toBe(HTTP_NO_CONTENT);
    const dev = (await list()).find((t) => t.key === 'dev');
    expect(dev).toMatchObject({ customized: false, title: 'Developer' });
  });

  it('adds, edits and removes a custom definition, listed after the built-ins', async () => {
    const made = await addCustom();
    expect(made).toMatchObject({ builtin: false, customized: false, ...TEXTS });
    expect(made).toMatchObject({ cardDescription: TEXTS.description, handleHint: 'reviewer' });
    expect(made.key).toMatch(/^custom-[0-9A-Z]{26}$/);
    const edited = { ...TEXTS, title: 'Strict reviewer' };
    expect(await (await call('PUT', tpl(`/${made.key}`), edited)).json()).toMatchObject(edited);
    expect((await list()).map((t) => t.key)).toEqual([...BUILTIN_AGENT_TEMPLATE_KEYS, made.key]);
    expect((await call('DELETE', tpl(`/${made.key}`))).status).toBe(HTTP_NO_CONTENT);
    expect((await call('DELETE', tpl(`/${made.key}`))).status).toBe(HTTP_NOT_FOUND);
    expect((await call('PUT', tpl(`/${made.key}`), TEXTS)).status).toBe(HTTP_NOT_FOUND);
  });

  it('stores a built-in setupKey and clears it on reset', async () => {
    const res = await call('PUT', tpl('/dev'), { ...OVERRIDE, setupKey: 'custom-x' });
    expect(await res.json()).toMatchObject({ key: 'dev', setupKey: 'custom-x' });
    expect((await list()).find((t) => t.key === 'dev')?.setupKey).toBe('custom-x');
    await call('PUT', tpl('/dev'), OVERRIDE);
    expect((await list()).find((t) => t.key === 'dev')?.setupKey).toBe('developer');
    await call('PUT', tpl('/dev'), { ...OVERRIDE, setupKey: 'custom-x' });
    expect((await call('DELETE', tpl('/dev'))).status).toBe(HTTP_NO_CONTENT);
    expect((await list()).find((t) => t.key === 'dev')?.setupKey).toBe('developer');
  });

  it('round-trips a custom setupKey; none means general', async () => {
    expect((await addCustom()).setupKey).toBe('general');
    const made = await addCustom({ ...TEXTS, setupKey: 'custom-a' });
    expect(made.setupKey).toBe('custom-a');
    const edited = { ...TEXTS, setupKey: 'custom-b' };
    expect(await (await call('PUT', tpl(`/${made.key}`), edited)).json()).toMatchObject(edited);
    expect((await list()).at(-1)?.setupKey).toBe('custom-b');
  });

  it('answers 413 payload_too_large for an oversized body', async () => {
    const res = await call('POST', tpl(), { ...TEXTS, pad: 'x'.repeat(100_000) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'payload_too_large' });
  });

  it('answers 404 for an unknown key', async () => {
    expect((await call('PUT', tpl('/custom'), TEXTS)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', tpl('/nope'))).status).toBe(HTTP_NOT_FOUND);
  });

  it('reset restores every built-in and keeps the custom definitions', async () => {
    await call('PUT', tpl('/qa'), OVERRIDE);
    await call('PUT', tpl('/assistant'), OVERRIDE);
    const made = await addCustom();
    expect((await call('POST', tpl(':reset'))).status).toBe(HTTP_NO_CONTENT);
    const templates = await list();
    expect(templates.filter((t) => t.customized)).toEqual([]);
    expect(templates.at(-1)).toEqual(made);
  });

  it('answers 409 once the user has the most custom definitions', async () => {
    for (let i = 0; i < MAX_CUSTOM_TEMPLATES; i++) await addCustom();
    const res = await call('POST', tpl(), TEXTS);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'template_limit' });
    expect([...store.values()]).toHaveLength(MAX_CUSTOM_TEMPLATES);
  });

  it.each([
    ['missing title', { description: '', instructions: 'x' }],
    ['empty instructions', { ...TEXTS, instructions: '' }],
    ['long title', { ...TEXTS, title: 't'.repeat(81) }],
    ['long description', { ...TEXTS, description: 'd'.repeat(301) }],
    ['long instructions', { ...TEXTS, instructions: 'i'.repeat(16001) }],
    ['extra key', { ...TEXTS, key: 'dev' }],
    ['bad setupKey', { ...TEXTS, setupKey: 'Bad Key' }],
    ['not JSON', 'x'],
  ])('answers 400 for %s', async (_, body) => {
    const res = await call('POST', tpl(), body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.json()).toMatchObject({ code: 'invalid_body' });
    expect((await call('PUT', tpl('/pm'), body)).status).toBe(HTTP_BAD_REQUEST);
    expect(store.size).toBe(0);
  });
});

describe('custom handle hints', () => {
  it.each([
    ['Code Reviewer!', 'code-reviewer'],
    ['  --Ops--  ', 'ops'],
    ['x'.repeat(40), 'x'.repeat(32)],
    ['éé', 'my-agent'],
    ['All', 'my-agent'],
  ])('derives %j as %s', (title, hint) => {
    expect(customHandleHint(title)).toBe(hint);
  });
});

describe('creating agents from definitions', () => {
  const post = (body: object): Promise<Response> =>
    call('POST', '/v1/agents', { handle: 'alice-dev', title: 'Alice', ...body });

  it('uses the built-in definition for a role and for a template key', async () => {
    expect((await post({ role: 'qa' })).status).toBe(HTTP_CREATED);
    expect(sentSpec(createAgent)).toMatchObject({
      name: 'Alice',
      description: 'Quality assurance engineer.',
      instructions: BUILTIN_AGENT_TEMPLATES.find((t) => t.key === 'qa')?.instructions,
    });
    createAgent.mockClear();
    expect((await post({ template: 'assistant' })).status).toBe(HTTP_CREATED);
    expect(sentSpec(createAgent)).not.toHaveProperty('description');
    expect(sentSpec(createAgent)).toMatchObject({ instructions: DEFAULT_INSTRUCTIONS });
  });

  it('uses the user override of a built-in for both role and template', async () => {
    await call('PUT', tpl('/dev'), OVERRIDE);
    for (const pick of [{ role: 'dev' }, { template: 'dev' }]) {
      createAgent.mockClear();
      expect((await post(pick)).status).toBe(HTTP_CREATED);
      const spec = sentSpec(createAgent);
      expect(spec).toMatchObject({ name: 'Alice', instructions: OVERRIDE.instructions });
      expect(spec).not.toHaveProperty('description');
    }
  });

  it('uses a custom definition, and keeps custom role a blank start', async () => {
    const made = await addCustom();
    expect((await post({ template: made.key })).status).toBe(HTTP_CREATED);
    const { description, instructions } = TEXTS;
    expect(sentSpec(createAgent)).toMatchObject({ description, instructions });
    createAgent.mockClear();
    await call('PUT', tpl('/assistant'), OVERRIDE);
    expect((await post({ role: 'custom' })).status).toBe(HTTP_CREATED);
    expect(sentSpec(createAgent)).toMatchObject({ instructions: DEFAULT_INSTRUCTIONS });
  });

  it('answers 404 unknown_template for a missing custom key and creates nothing', async () => {
    const res = await post({ template: `custom-${ulid()}` });
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(await res.json()).toMatchObject({ code: 'unknown_template' });
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('leaves existing agents alone when definitions change', async () => {
    await call('PUT', tpl('/dev'), OVERRIDE);
    await call('POST', tpl(':reset'));
    await addCustom();
    for (const fn of [createAgent, getDefinition, resolveHandle, getAgent]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});

describe('first-agent bootstrap', () => {
  const bootstrap = (pool: pg.Pool) => {
    const created = vi.fn().mockResolvedValue({ id: ulid() });
    const deps = {
      pool,
      agents: { listAgents: () => Promise.resolve({ agents: [] }) },
      agentAdmin: { createAgent: created },
    } as unknown as BootstrapDeps;
    return { created, run: () => ensureFirstAgent(deps, { userId: USER, username: 'ada' }) };
  };

  it('creates one Assistant from the built-in definition', async () => {
    const { created, run } = bootstrap(fakePool(new Map()));
    expect((await run()).status).toBe('created');
    expect(created).toHaveBeenCalledTimes(1);
    const spec = sentSpec(created);
    expect(spec).toMatchObject({ name: 'Assistant', instructions: DEFAULT_INSTRUCTIONS });
    expect(spec).not.toHaveProperty('description');
  });

  it('uses the user effective assistant definition', async () => {
    const texts = { title: 'Helper', description: 'Mine.', instructions: 'Be brief.' };
    const rows = new Map([['assistant', { key: 'assistant', builtin: true, ...texts, seq: 1 }]]);
    const { created, run } = bootstrap(fakePool(rows));
    expect((await run()).status).toBe('created');
    expect(sentSpec(created)).toMatchObject({
      name: 'Helper',
      description: 'Mine.',
      instructions: 'Be brief.',
    });
  });
});
