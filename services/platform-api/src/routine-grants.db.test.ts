/**
 * Routine grant routes end to end over real Postgres RLS (Refs #860): the server sets the times, a
 * fresh step-up is required, the spec hash must match, and another user's routine is a 404.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import { routineSpecHash } from '@magnet/runtime-contracts';
import { AuthError, createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { insertAgentPair, stubAgents, stubDirectory } from './test-helpers.js';
import type { Verifier } from './routes.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const DAY_S = 86_400;
const SKEW_S = 5;
const PROMPT = 'Summarise my inbox';
const FORGED_CREATED_AT = 5;
const FORGED_EXPIRES_AT = 4_102_444_800;
let agentA = '';
let specA = '';
const specOf = (prompt: string): Promise<string> =>
  routineSpecHash({ agent_id: agentA, kind: 'schedule', event_filter: null, prompt });

/** `good-<name>` is a plain login; `good-<name>-stepup` carries a fresh step-up. */
const verifier: Verifier = {
  verify(input) {
    const token = (input ?? '').replace(/^Bearer\s+/i, '');
    if (!token.startsWith('good-')) return Promise.reject(new AuthError('invalid', 'bad'));
    const stepUp = token.endsWith('-stepup');
    const subject = token.slice('good-'.length).replace(/-stepup$/, '');
    return Promise.resolve({
      issuer: 'https://issuer',
      subject,
      preferredUsername: 'name',
      email: `${subject}@example.com`,
      emailVerified: true,
      ...(stepUp ? { acr: 'stepup', authTime: Math.floor(Date.now() / 1000) } : {}),
    });
  },
};

const grantBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  spec_hash: specA,
  commands: [{ action: 'exec', command: 'ls -la', mode: 'none', ports: [] }],
  hosts: ['example.com'],
  limits: { wall_clock_s: 600, cpu_s: 600, memory_mib: 512, processes: 32 },
  ttl_s: DAY_S,
  ...over,
});

interface GrantJson {
  routine_id: string;
  spec_hash: string;
  created_at: number;
  expires_at: number;
}
/** What GET answers: the grant, where it stands, and the server clock (epoch seconds). */
interface GrantView extends GrantJson {
  state: 'active' | 'expired' | 'spec_changed';
  now: number;
}

describe.skipIf(!databaseUrl)('routine grant routes (integration, Refs #860)', () => {
  let server: HttpServer;
  let admin: pg.Pool;
  let routines: pg.Pool;
  let base = '';
  let routineA = '';
  let routineB = '';

  beforeAll(async () => {
    const url = databaseUrl ?? '';
    await migrate(url);
    const userA = ulid();
    const userB = ulid();
    admin = createPool(url);
    routines = createPool(url);
    routines.on('connect', (c) => void c.query('SET ROLE platform_api_routines'));
    const a = await insertAgentPair(admin, userA);
    const b = await insertAgentPair(admin, userB);
    agentA = a.senderAgentId;
    specA = await specOf(PROMPT);
    routineA = ulid();
    routineB = ulid();
    const insert = `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt)
      VALUES ($1, $2, $3, 'r', 'schedule', '0 9 * * *', $4)`;
    await admin.query('BEGIN');
    await admin.query("SELECT set_config('app.user_id', $1, true)", [userA]);
    await admin.query(insert, [routineA, userA, a.senderAgentId, PROMPT]);
    await admin.query('COMMIT');
    await admin.query('BEGIN');
    await admin.query("SELECT set_config('app.user_id', $1, true)", [userB]);
    await admin.query(insert, [routineB, userB, b.senderAgentId, 'other prompt']);
    await admin.query('COMMIT');
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier,
        userDirectory: stubDirectory({ a: userA, b: userB }, userA),
        agents: stubAgents(() => ({})),
        pool: routines,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
    await Promise.all([admin.end(), routines.end()]);
  });

  const call = (method: string, rid: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${base}/v1/routines/${rid}/grant`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('needs a fresh step-up to issue, and stores nothing without one', async () => {
    const res = await call('PUT', routineA, 'good-a', grantBody());
    expect(res.status).toBe(HTTP_FORBIDDEN);
    expect(((await res.json()) as { code: string }).code).toBe('step_up_required');
    expect((await call('GET', routineA, 'good-a')).status).toBe(HTTP_NOT_FOUND);
  });

  it('issues a grant with server-set times and reads it back', async () => {
    const before = Math.floor(Date.now() / 1000);
    const res = await call('PUT', routineA, 'good-a-stepup', grantBody({ ttl_s: 2 * DAY_S }));
    expect(res.status).toBe(HTTP_CREATED);
    const g = (await res.json()) as GrantJson;
    expect(g.routine_id).toBe(routineA);
    expect(g.spec_hash).toBe(specA);
    expect(Math.abs(g.created_at - before)).toBeLessThanOrEqual(SKEW_S);
    expect(g.expires_at).toBe(g.created_at + 2 * DAY_S);
    const read = await call('GET', routineA, 'good-a');
    expect(read.status).toBe(HTTP_OK);
    const view = (await read.json()) as GrantView;
    expect(view).toMatchObject({ ...g, state: 'active' });
    expect(Math.abs(view.now - before)).toBeLessThanOrEqual(SKEW_S);
  });

  it('reports spec_changed when the prompt is edited, and the routine API sends the new spec_hash', async () => {
    const patch = (body: unknown): Promise<Response> =>
      fetch(`${base}/v1/routines/${routineA}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const before = await patch({ name: 'renamed' });
    expect(((await before.json()) as { spec_hash: string }).spec_hash).toBe(specA);
    const edited = await patch({ prompt: 'a different prompt' });
    expect(edited.status).toBe(HTTP_OK);
    const newSpec = ((await edited.json()) as { spec_hash: string }).spec_hash;
    expect(newSpec).toBe(await specOf('a different prompt'));
    expect(((await (await call('GET', routineA, 'good-a')).json()) as GrantView).state).toBe(
      'spec_changed',
    );
    const list = await fetch(`${base}/v1/agents/${agentA}/routines`, {
      headers: { authorization: 'Bearer good-a' },
    });
    const listed = (await list.json()) as { routines: { id: string; spec_hash: string }[] };
    expect(listed.routines.find((r) => r.id === routineA)?.spec_hash).toBe(newSpec);
    expect((await patch({ prompt: PROMPT })).status).toBe(HTTP_OK);
  });

  it('refuses a body that names a time, a routine, a revocation or any other field', async () => {
    for (const extra of [
      { created_at: FORGED_CREATED_AT },
      { expires_at: FORGED_EXPIRES_AT },
      { routine_id: routineB },
      { revoked_at: null },
      { unattended: true },
    ]) {
      const res = await call('PUT', routineA, 'good-a-stepup', { ...grantBody(), ...extra });
      expect(res.status).toBe(HTTP_BAD_REQUEST);
    }
  });

  it('says in the 400 which command and why: exec_root, the desktop, and a wrong action', async () => {
    const ok = { action: 'exec', command: 'ls', mode: 'none', ports: [] };
    const field = async (entry: unknown): Promise<[string, string]> => {
      const res = await call(
        'PUT',
        routineA,
        'good-a-stepup',
        grantBody({ commands: [ok, entry] }),
      );
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      const { fields } = (await res.json()) as { fields: Record<string, string[]> };
      const [key = ''] = Object.keys(fields);
      return [key, fields[key]?.[0] ?? ''];
    };
    const [rootKey, rootMsg] = await field({ ...ok, action: 'exec_root' });
    expect([rootKey, rootMsg]).toEqual([
      'commands.1.action',
      'root is never granted to an unattended run; use start_program, exec or run_job',
    ]);
    const start = { action: 'start_program', command: 'srv', ports: [] };
    const [deskKey, deskMsg] = await field({ ...start, mode: 'desktop' });
    expect(deskKey).toBe('commands.1.mode');
    expect(deskMsg).toMatch(/^the real desktop is never granted/);
    const [actKey, actMsg] = await field({ ...ok, action: 'click' });
    expect([actKey, actMsg]).toEqual([
      'commands.1.action',
      'action must be start_program, exec or run_job',
    ]);
  });

  it('refuses a ttl over 30 days, a wildcard host and exec_root with 400', async () => {
    const bodies = [
      grantBody({ ttl_s: 30 * DAY_S + 1 }),
      grantBody({ hosts: ['*.example.com'] }),
      grantBody({ commands: [{ action: 'exec_root', command: 'id', mode: 'none', ports: [] }] }),
    ];
    for (const body of bodies) {
      expect((await call('PUT', routineA, 'good-a-stepup', body)).status).toBe(HTTP_BAD_REQUEST);
    }
  });

  it('answers 409 spec_changed when the hash is not the stored routine', async () => {
    const res = await call(
      'PUT',
      routineA,
      'good-a-stepup',
      grantBody({ spec_hash: await specOf('an older prompt') }),
    );
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(((await res.json()) as { code: string }).code).toBe('spec_changed');
  });

  it("answers 404 for another user's routine on every method", async () => {
    expect((await call('PUT', routineB, 'good-a-stepup', grantBody())).status).toBe(HTTP_NOT_FOUND);
    expect((await call('GET', routineB, 'good-a')).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', routineB, 'good-a')).status).toBe(HTTP_NOT_FOUND);
    expect((await call('GET', ulid(), 'good-a')).status).toBe(HTTP_NOT_FOUND);
  });

  it('revokes with DELETE (no step-up needed to take power away) and then has no grant', async () => {
    expect((await call('DELETE', routineA, 'good-a')).status).toBe(HTTP_NO_CONTENT);
    expect((await call('GET', routineA, 'good-a')).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', routineA, 'good-a')).status).toBe(HTTP_NOT_FOUND);
  });

  it('rejects a malformed routine id with 400', async () => {
    expect((await call('GET', 'not-an-id', 'good-a')).status).toBe(HTTP_BAD_REQUEST);
  });

  it('revokes the grant when a PATCH changes the schedule, and keeps it for a rename (infosec L2)', async () => {
    const patch = (body: unknown): Promise<Response> =>
      fetch(`${base}/v1/routines/${routineA}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await call('PUT', routineA, 'good-a-stepup', grantBody())).status).toBe(HTTP_CREATED);
    expect((await patch({ name: 'renamed' })).status).toBe(HTTP_OK);
    expect((await call('GET', routineA, 'good-a')).status).toBe(HTTP_OK);
    expect((await patch({ cron: '* * * * *' })).status).toBe(HTTP_OK);
    expect((await call('GET', routineA, 'good-a')).status).toBe(HTTP_NOT_FOUND);
  });
});
