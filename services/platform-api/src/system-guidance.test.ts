import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRoutes } from './routes.js';
import { migrationsDir } from '@magnet/db';
import {
  SYSTEM_GUIDANCE_KEYS,
  SYSTEM_GUIDANCE_MAX_CHARS,
  SYSTEM_GUIDANCE_SECTIONS,
  SystemGuidanceList,
  SystemGuidanceSection,
} from '@magnet/api-contract/system-guidance';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const USER_A = ulid();
const USER_B = ulid();
const FIRST = SYSTEM_GUIDANCE_SECTIONS[0]?.key ?? '';

/** In-memory stand-in for runtime.user_system_guidance, keyed `user\0key`, answering the three statements the routes run. */
const rows = new Map<string, string>();
let userId = '';
const fakeClient = {
  query: (sql: string, params: string[] = []): Promise<{ rows: unknown[] }> => {
    if (sql.startsWith('SELECT set_config')) userId = params[0] ?? '';
    if (sql.startsWith('SELECT key, text')) {
      const mine = [...rows].filter(([k]) => k.startsWith(`${userId}\0`));
      return Promise.resolve({ rows: mine.map(([k, text]) => ({ key: k.split('\0')[1], text })) });
    }
    if (sql.startsWith('INSERT')) rows.set(`${userId}\0${params[0]}`, params[1] ?? '');
    if (sql.startsWith('DELETE')) rows.delete(`${userId}\0${params[0]}`);
    return Promise.resolve({ rows: [] });
  },
  release: (): void => undefined,
};
const pool = { connect: () => Promise.resolve(fakeClient) } as unknown as pg.Pool;

let server: HttpServer;
let base: string;
const call = (method: string, path: string, body?: unknown, user = 'a'): Promise<Response> =>
  fetch(`${base}/v1/me/system-guidance${path}`, {
    method,
    headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const list = async (user = 'a'): Promise<SystemGuidanceList> =>
  SystemGuidanceList.parse(await (await call('GET', '', undefined, user)).json());

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents: stubAgents(() => ({})),
      pool,
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => rows.clear());

describe('system guidance routes', () => {
  it('returns every default section, uncustomized, when there are no overrides', async () => {
    const res = await call('GET', '');
    expect(res.status).toBe(HTTP_OK);
    const { sections } = SystemGuidanceList.parse(await res.json());
    expect(sections.map((s) => s.key)).toEqual(SYSTEM_GUIDANCE_KEYS);
    for (const s of sections) {
      expect(s.customized).toBe(false);
      expect(s.text).toBe(s.defaultText);
    }
  });

  it('PUT stores an override that GET reports as customized, for that user only', async () => {
    const res = await call('PUT', `/${FIRST}`, { text: 'my words' });
    expect(res.status).toBe(HTTP_OK);
    const saved = SystemGuidanceSection.parse(await res.json());
    expect(saved).toMatchObject({ key: FIRST, text: 'my words', customized: true });
    const mine = (await list()).sections.find((s) => s.key === FIRST);
    expect(mine).toMatchObject({ text: 'my words', customized: true });
    expect(mine?.defaultText).toBe(SYSTEM_GUIDANCE_SECTIONS[0]?.defaultText);
    expect((await list('b')).sections.every((s) => !s.customized)).toBe(true);
  });

  it('DELETE resets to the default and is idempotent', async () => {
    await call('PUT', `/${FIRST}`, { text: 'my words' });
    expect((await call('DELETE', `/${FIRST}`)).status).toBe(HTTP_NO_CONTENT);
    expect((await call('DELETE', `/${FIRST}`)).status).toBe(HTTP_NO_CONTENT);
    expect((await list()).sections.every((s) => !s.customized)).toBe(true);
  });

  it.each([
    ['unknown key', 'PUT', '/nope', { text: 'x' }],
    ['unknown key on delete', 'DELETE', '/nope', undefined],
    ['empty text', 'PUT', `/${FIRST}`, { text: '' }],
    ['too long', 'PUT', `/${FIRST}`, { text: 'x'.repeat(SYSTEM_GUIDANCE_MAX_CHARS + 1) }],
    ['missing text', 'PUT', `/${FIRST}`, {}],
    ['extra field', 'PUT', `/${FIRST}`, { text: 'x', other: 1 }],
  ])('rejects %s with 400 and stores nothing', async (_name, method, path, body) => {
    expect((await call(method, path, body)).status).toBe(HTTP_BAD_REQUEST);
    expect(rows.size).toBe(0);
  });

  it('answers 413 payload_too_large for an oversized body and 400 for malformed JSON', async () => {
    const big = await call('PUT', `/${FIRST}`, { text: 'x'.repeat(SYSTEM_GUIDANCE_MAX_CHARS * 7) });
    expect(big.status).toBe(HTTP_PAYLOAD_TOO_LARGE);
    expect(await big.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
    const bad = await fetch(`${base}/v1/me/system-guidance/${FIRST}`, {
      method: 'PUT',
      headers: { authorization: 'Bearer good-a' },
      body: '{not json',
    });
    expect(bad.status).toBe(HTTP_BAD_REQUEST);
  });

  it('accepts text of exactly the maximum length', async () => {
    const text = 'x'.repeat(SYSTEM_GUIDANCE_MAX_CHARS);
    expect((await call('PUT', `/${FIRST}`, { text })).status).toBe(HTTP_OK);
  });
});

describe('system guidance sections', () => {
  it('have unique keys and defaults within the length limit', () => {
    expect(new Set(SYSTEM_GUIDANCE_KEYS).size).toBe(SYSTEM_GUIDANCE_KEYS.length);
    for (const s of SYSTEM_GUIDANCE_SECTIONS) {
      expect(s.defaultText.length).toBeGreaterThan(0);
      expect(s.defaultText.length).toBeLessThanOrEqual(SYSTEM_GUIDANCE_MAX_CHARS);
    }
  });

  it('tell the agent where drafts and finished work go, and how to share a screenshot', () => {
    const text = SYSTEM_GUIDANCE_SECTIONS.find((s) => s.key === 'files_and_sharing')?.defaultText;
    expect(text).toContain('`import -window root <folder>/<name>.png`');
    expect(text).toMatch(/drafts and intermediate files to the scratch folder of your task/);
    expect(text).toMatch(/only finished work in shared folders/);
    expect(text).toMatch(/your own folder, or in a room the room folder/);
    // the environment block names the folders: this text also reaches agents without them
    expect(text).not.toMatch(/\/shared\/|~\/scratch|\/rooms\//);
    expect(text).not.toMatch(/\b(delete|remove)\b/i);
  });

  it('match the key CHECK and length limit of migration 0078', () => {
    const sql = readFileSync(resolve(migrationsDir, '0078_user_system_guidance.sql'), 'utf8');
    const check = /key text NOT NULL CHECK \(key IN \(([^)]*)\)\)/.exec(sql)?.[1] ?? '';
    const keys = [...check.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(keys).toEqual(SYSTEM_GUIDANCE_KEYS);
    expect(sql).toContain(`char_length(text) BETWEEN 1 AND ${SYSTEM_GUIDANCE_MAX_CHARS}`);
  });
});
