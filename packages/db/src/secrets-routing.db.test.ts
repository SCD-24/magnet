import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  fixture,
  PG_UNIQUE_VIOLATION,
  randomUlid,
} from './__fixtures__/db.js';
import { migrate } from './migrate.js';
import {
  insertSecretRequest,
  listActiveHostSecrets,
  markSecretRevoked,
  updateSecretRouting,
} from './secrets.js';

const PG_CHECK_VIOLATION = '23514';
const HOST = 'api.example.com';
const REQUEST = { name: 'github', host: HOST, scheme: 'bearer' } as const;
const ROUTE_SQL = `INSERT INTO runtime.user_secret
  (user_id, name, host, scheme, path_prefixes, agent_ids, unscoped_default)
  VALUES ($1, $2, $3, 'bearer', $4, $5, $6)`;
const AGENT_X = fixture('X1');
const AGENT_Y = fixture('Y1');
const AGENT_Z = fixture('Z1');
const MAX_PREFIXES = 8;

/** One routed secret of `user` on HOST; `agents` empty means no agent (#45 W8): it clashes with nothing. */
function route(user: string, name: string, prefixes: string[], agents: string[] = [], def = false) {
  return [user, name, HOST, prefixes, agents, def];
}

/** Runs `sql`, returning the error's code and detail (undefined when it succeeds). */
async function failure(c: pg.Client, sql: string, params: unknown[]) {
  await c.query('SAVEPOINT attempt');
  try {
    await c.query(sql, params);
    await c.query('RELEASE SAVEPOINT attempt');
    return undefined;
  } catch (error) {
    await c.query('ROLLBACK TO attempt');
    const { code, detail } = error as { code?: string; detail?: string };
    return { code, detail };
  }
}

describe.skipIf(!dbUrl)('user secret routing (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  /** Runs `fn` as `role` for `user` in a transaction that is always rolled back. */
  async function asRole(role: string, user: string, fn: () => Promise<void>): Promise<void> {
    await c.query('BEGIN');
    try {
      await asTenant(c, user);
      await c.query(`SET LOCAL ROLE ${role}`);
      await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }
  it('stores routing fields given on insert and keeps the conflict error', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const routing = { pathPrefixes: ['/repos'], agentIds: [AGENT_X], unscopedDefault: true };
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST, ...routing });
      expect(row).toMatchObject({
        path_prefixes: ['/repos'],
        agent_ids: [AGENT_X],
        unscoped_default: true,
        respect_existing_auth: false,
      });
      const clash = insertSecretRequest(c, {
        userId: A,
        ...REQUEST,
        name: 'second',
        pathPrefixes: ['/repos'],
        agentIds: [AGENT_X],
      });
      await expect(clash).rejects.toMatchObject({ code: PG_UNIQUE_VIOLATION, detail: 'github' });
    });
  });

  it('updates only the routing fields given, and only on a live row', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST, reason: 'keep' });
      const updated = await updateSecretRouting(c, {
        userId: A,
        secretId: row.id,
        pathPrefixes: ['/repos'],
        unscopedDefault: true,
      });
      expect(updated).toMatchObject({
        id: row.id,
        reason: 'keep',
        path_prefixes: ['/repos'],
        agent_ids: [],
        unscoped_default: true,
        respect_existing_auth: false,
      });
      const agents = await updateSecretRouting(c, {
        userId: A,
        secretId: row.id,
        agentIds: [AGENT_X],
      });
      expect(agents).toMatchObject({ path_prefixes: ['/repos'], agent_ids: [AGENT_X] });
      await asTenant(c, B);
      expect(
        await updateSecretRouting(c, { userId: B, secretId: row.id, agentIds: [] }),
      ).toBeNull();
      await asTenant(c, A);
      const second = await insertSecretRequest(c, {
        userId: A,
        ...REQUEST,
        name: 'second',
        pathPrefixes: ['/gists'],
        agentIds: [AGENT_X],
      });
      const clash = updateSecretRouting(c, {
        userId: A,
        secretId: second.id,
        pathPrefixes: ['/repos'],
      });
      await expect(clash).rejects.toMatchObject({ code: PG_UNIQUE_VIOLATION, detail: 'github' });
    });
  });

  it('lists a host’s live secrets with their routing fields, oldest first', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const first = await insertSecretRequest(c, { userId: A, ...REQUEST });
      const gone = await insertSecretRequest(c, {
        userId: A,
        ...REQUEST,
        name: 'gone',
        pathPrefixes: ['/x'],
      });
      await markSecretRevoked(c, A, gone.id);
      const routed = await insertSecretRequest(c, {
        userId: A,
        ...REQUEST,
        name: 'routed',
        pathPrefixes: ['/repos'],
        agentIds: [AGENT_X],
      });
      await insertSecretRequest(c, { userId: A, ...REQUEST, name: 'other', host: 'b.io' });
      expect(await listActiveHostSecrets(c, { userId: A, host: HOST })).toEqual([first, routed]);
      await asTenant(c, B);
      expect(await listActiveHostSecrets(c, { userId: B, host: HOST })).toEqual([]);
    });
  });

  it('gives a row written the old way the routing defaults; two secrets that list no agent do not clash', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const row = await insertSecretRequest(c, { userId: A, ...REQUEST });
      const cols = await c.query(
        `SELECT path_prefixes, agent_ids, unscoped_default, respect_existing_auth
          FROM runtime.user_secret WHERE id = $1`,
        [row.id],
      );
      expect(cols.rows[0]).toEqual({
        path_prefixes: [],
        agent_ids: [],
        unscoped_default: false,
        respect_existing_auth: false,
      });
      expect(await failure(c, ROUTE_SQL, route(A, 'second', []))).toBeUndefined();
      const ticked = await failure(c, ROUTE_SQL, route(A, 'third', [], [AGENT_X]));
      expect(ticked).toBeUndefined();
      const clash = await failure(c, ROUTE_SQL, route(A, 'fourth', [], [AGENT_X]));
      expect(clash).toEqual({ code: PG_UNIQUE_VIOLATION, detail: 'third' });
    });
  });

  it('refuses a second default for one agent and names the holder in DETAIL', async () => {
    await asRole('platform_api_secrets', A, async () => {
      await c.query(ROUTE_SQL, route(A, 'first', [], [AGENT_X]));
      const err = await failure(c, ROUTE_SQL, route(A, 'second', ['/repos'], [AGENT_X], true));
      expect(err).toEqual({ code: PG_UNIQUE_VIOLATION, detail: 'first' });
      expect(await failure(c, ROUTE_SQL, route(A, 'third', ['/repos']))).toBeUndefined();
    });
  });

  it('allows a prefix beside a default and refuses the same prefix twice', async () => {
    await asRole('platform_api_secrets', A, async () => {
      await c.query(ROUTE_SQL, route(A, 'scoped', ['/repos', '/user'], [AGENT_X]));
      expect(await failure(c, ROUTE_SQL, route(A, 'fallback', [], [AGENT_X]))).toBeUndefined();
      const err = await failure(c, ROUTE_SQL, route(A, 'again', ['/gists', '/user'], [AGENT_X]));
      expect(err).toEqual({ code: PG_UNIQUE_VIOLATION, detail: 'scoped' });
    });
  });

  it('refuses overlapping agent lists on one prefix and allows disjoint or no-agent lists', async () => {
    await asRole('platform_api_secrets', A, async () => {
      await c.query(ROUTE_SQL, route(A, 'xy', ['/repos'], [AGENT_X, AGENT_Y]));
      const err = await failure(c, ROUTE_SQL, route(A, 'y', ['/repos'], [AGENT_Y]));
      expect(err).toEqual({ code: PG_UNIQUE_VIOLATION, detail: 'xy' });
      expect(await failure(c, ROUTE_SQL, route(A, 'z', ['/repos'], [AGENT_Z]))).toBeUndefined();
      expect(await failure(c, ROUTE_SQL, route(A, 'all', ['/repos']))).toBeUndefined();
    });
  });

  it('frees a revoked secret’s keys', async () => {
    await asRole('platform_api_secrets', A, async () => {
      await c.query(ROUTE_SQL, route(A, 'old', ['/repos'], [AGENT_X]));
      const err = await failure(c, ROUTE_SQL, route(A, 'new', ['/repos'], [AGENT_X]));
      expect(err).toEqual({ code: PG_UNIQUE_VIOLATION, detail: 'old' });
      await c.query("UPDATE runtime.user_secret SET status = 'revoked' WHERE name = 'old'");
      expect(await failure(c, ROUTE_SQL, route(A, 'new', ['/repos'], [AGENT_X]))).toBeUndefined();
      const back = "UPDATE runtime.user_secret SET status = 'set' WHERE name = 'old'";
      expect(await failure(c, back, [])).toEqual({ code: PG_UNIQUE_VIOLATION, detail: 'new' });
    });
  });

  it('lets the worker role insert a routed secret under the same conflict rule', async () => {
    await asRole('agent_worker_secrets', A, async () => {
      await c.query(ROUTE_SQL, route(A, 'mine', ['/repos'], [AGENT_X]));
      const err = await failure(c, ROUTE_SQL, route(A, 'also', ['/repos'], [AGENT_X]));
      expect(err).toEqual({ code: PG_UNIQUE_VIOLATION, detail: 'mine' });
    });
  });

  it('rejects malformed prefixes, too many prefixes and non-ULID agent ids', async () => {
    await asRole('platform_api_secrets', A, async () => {
      const bad = [
        ['repos'],
        ['/repos/'],
        ['//'],
        ['/a/../b'],
        ['/./a'],
        ['/a%2Fb'],
        ['/a b'],
        ['/a', null],
        Array.from({ length: MAX_PREFIXES + 1 }, (_, i) => `/p${i}`),
      ];
      for (const [i, prefixes] of bad.entries()) {
        const err = await failure(c, ROUTE_SQL, route(A, `bad${i}`, prefixes as string[]));
        expect(err?.code, JSON.stringify(prefixes)).toBe(PG_CHECK_VIOLATION);
      }
      const agent = await failure(c, ROUTE_SQL, route(A, 'agent', ['/a'], ['not-a-ulid']));
      expect(agent?.code).toBe(PG_CHECK_VIOLATION);
      const ok = ['/', ...Array.from({ length: MAX_PREFIXES - 1 }, (_, i) => `/p${i}`)];
      expect(await failure(c, ROUTE_SQL, route(A, 'ok', ok))).toBeUndefined();
      expect(await failure(c, ROUTE_SQL, route(A, 'dots', ['/v1.2/a_b~c-d']))).toBeUndefined();
    });
  });

  it('lets exactly one of two concurrent conflicting inserts commit', async () => {
    const user = randomUlid();
    const [one, two] = [new pg.Client(dbUrl), new pg.Client(dbUrl)];
    await Promise.all([one.connect(), two.connect()]);
    const begin = async (k: pg.Client) => {
      await k.query('BEGIN');
      await asTenant(k, user);
      await k.query('SET LOCAL ROLE platform_api_secrets');
    };
    try {
      await Promise.all([begin(one), begin(two)]);
      await one.query(ROUTE_SQL, route(user, 'first', ['/repos'], [AGENT_X]));
      const second = two.query(ROUTE_SQL, route(user, 'second', ['/repos'], [AGENT_X])).then(
        () => undefined,
        (error: unknown) => error,
      );
      await one.query('COMMIT');
      expect(await second).toMatchObject({ code: PG_UNIQUE_VIOLATION, detail: 'first' });
      await two.query('ROLLBACK');
    } finally {
      await one.query('ROLLBACK').catch(() => undefined);
      await begin(one);
      await one.query("UPDATE runtime.user_secret SET status = 'revoked'");
      await one.query('DELETE FROM runtime.user_secret');
      await one.query('COMMIT');
      await Promise.all([one.end(), two.end()]);
    }
  });
});
