/**
 * The internal routine-actions handler end to end over mTLS and real Postgres: the handler runs
 * its own SET LOCAL ROLE platform_api_routines, so the 0111 grants and row-level security apply.
 * Decisions are seeded with the Action Hash from the shared module, as the Guard writes them.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it.
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { MAX_ROUTINES_PER_USER, createPool, migrate, withUserContext } from '@magnet/db';
import { actionHash, routineActionEnvelope } from '@magnet/runtime-contracts';
import type { RoutineMutationAction } from '@magnet/runtime-contracts';
import { createLogger, spiffeId, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DECISION_EXPIRED_TEXT,
  DECISION_INVALID_TEXT,
  FIRST_EXECUTION_MAX_AGE_SECONDS,
  ROUTINE_ACTIONS_PATH,
  createAgentRoutinesHandler,
} from './agent-routines.js';
import { insertAgentPair } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const FIXTURES = '../../../packages/service-kit/src/__fixtures__/';
const fx = (name: string): Buffer => readFileSync(new URL(FIXTURES + name, import.meta.url));
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_UNPROCESSABLE = 422;
/** Seconds a decision is kept clear of the age limit on either side. */
const AGE_MARGIN_SECONDS = 60;
const NEW_ROUTINE = { name: 'Digest', cron: '0 9 * * *', timezone: 'UTC', prompt: 'summarise' };

const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, routine_id)
  VALUES ($1, $2, $3, 'normal', 0, $4)`;
const DECISION_SQL = `INSERT INTO policy.policy_decision (id, user_id, agent_id, task_id, action_hash,
  outcome, stage, reason, decided_at, request_id, tool_ref, superseded_at)
  VALUES ($1, $2, $3, $4, $5, $6, 'rules', 'test', now() - make_interval(secs => $7), $8, $9, $10)`;
const ROW_SQL = 'SELECT prompt_author, enabled, paused_by FROM scheduling.routine WHERE id = $1';
const COUNT_SQL = 'SELECT count(*)::int AS n FROM scheduling.routine WHERE agent_id = $1';
const CLAIM_SQL =
  'SELECT user_id, agent_id, result FROM scheduling.routine_action WHERE decision_id = $1';

interface Reply {
  status: number;
  body: { ok: boolean; text?: string; result?: unknown };
}

/** How a seeded decision differs from a current, fresh ALLOW. */
interface DecisionOptions {
  outcome?: string;
  ageSeconds?: number;
  superseded?: boolean;
  /** Seed the decision under another user than the request names. */
  ownerId?: string;
  /** Run as a routine-run task (runtime.task.routine_id set). */
  routineRun?: boolean;
  requestId?: string;
}

describe.skipIf(databaseUrl === undefined)(
  'POST /v1/routine-actions (requires DATABASE_URL)',
  () => {
    let server: HttpServer;
    let admin: ReturnType<typeof createPool>;
    let handlerPool: ReturnType<typeof createPool>;

    beforeAll(async () => {
      await migrate(databaseUrl ?? '');
      admin = createPool(databaseUrl ?? '');
      // The production pool's login role; the handler switches to platform_api_routines itself.
      handlerPool = createPool(databaseUrl ?? '');
      const logger = createLogger('test', 'silent');
      server = await startHttpServer({
        ...{ service: 'test', port: 0, host: '127.0.0.1', logger },
        tls: { cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') },
        handler: createAgentRoutinesHandler({
          ...{ pool: handlerPool, logger, allowedCallers: [spiffeId('allowed')] },
        }),
      });
    });
    afterAll(async () => {
      await server.close();
      await Promise.all([admin.end(), handlerPool.end()]);
    });

    function post(body: unknown): Promise<Reply> {
      return new Promise<Reply>((resolve, reject) => {
        const req = request(
          {
            ...{ host: '127.0.0.1', port: server.port, servername: 'localhost' },
            ...{ path: ROUTINE_ACTIONS_PATH, method: 'POST', ca: fx('test-ca.crt') },
            ...{ cert: fx('test-allowed.crt'), key: fx('test-allowed.key') },
          },
          (res) => {
            let data = '';
            res.on('data', (c: Buffer) => (data += c.toString()));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) as Reply['body'] }),
            );
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify(body));
      });
    }

    /** A fresh user owning agents `a` (the caller) and `other`, with one attended task. */
    async function seed() {
      const userId = ulid();
      const { senderAgentId: a, recipientAgentId: other } = await insertAgentPair(admin, userId);
      const as = <T>(fn: Parameters<typeof withUserContext<T>>[2]) =>
        withUserContext(admin, userId, fn);
      const newTask = async (agentId: string, routineId: string | null) => {
        const taskId = ulid();
        await as((c) => c.query(TASK_SQL, [taskId, agentId, userId, routineId]));
        return taskId;
      };
      /** Seed the Guard's decision for `action` and return the request the worker would send. */
      const decide = async (
        action: RoutineMutationAction,
        args: Record<string, unknown>,
        o: DecisionOptions & { agentId?: string } = {},
      ) => {
        const agentId = o.agentId ?? a;
        const taskId = await newTask(agentId, o.routineRun === true ? ulid() : null);
        const [decisionId, requestId, toolRef] = [
          ulid(),
          o.requestId ?? ulid(),
          `routines@1:${action}`,
        ];
        const parts = { userId, agentId, taskId, toolRef, arguments: args };
        const hash = Buffer.from(await actionHash(routineActionEnvelope(parts)));
        const owner = o.ownerId ?? userId;
        await withUserContext(admin, owner, (c) =>
          c.query(DECISION_SQL, [
            ...[decisionId, owner, agentId, taskId, hash, o.outcome ?? 'allow', o.ageSeconds ?? 0],
            ...[requestId, toolRef, o.superseded === true ? new Date() : null],
          ]),
        );
        return { decisionId, requestId, taskId, userId, agentId, toolRef, arguments: args };
      };
      const run = async (...args: Parameters<typeof decide>) => post(await decide(...args));
      const row = (id: string) => as(async (c) => (await c.query(ROW_SQL, [id])).rows[0]);
      const count = (agentId: string) =>
        as(async (c) => (await c.query<{ n: number }>(COUNT_SQL, [agentId])).rows[0]?.n);
      const claim = (decisionId: string) =>
        as(async (c) => (await c.query(CLAIM_SQL, [decisionId])).rows[0] as unknown);
      return { userId, a, other, decide, run, row, count, claim };
    }

    const routineOf = (reply: Reply) => {
      if (!reply.body.ok) throw new Error(`expected ok, got ${String(reply.body.text)}`);
      return (reply.body.result as { routine: { id: string; enabled: boolean; prompt: string } })
        .routine;
    };
    const refused = (status: number, text: string): Reply => ({
      status,
      body: { ok: false, text },
    });

    it('creates, updates, pauses, resumes and deletes its own routine, claiming each decision', async () => {
      const s = await seed();
      const createReq = await s.decide('create', NEW_ROUTINE);
      const created = routineOf(await post(createReq));
      expect(await s.row(created.id)).toEqual({
        ...{ prompt_author: `agent:${s.a}`, enabled: true, paused_by: null },
      });
      expect(await s.claim(createReq.decisionId)).toEqual({
        ...{ user_id: s.userId, agent_id: s.a },
        result: { routine: expect.objectContaining({ id: created.id }) as unknown },
      });
      const updated = routineOf(await s.run('update', { routine_id: created.id, prompt: 'new' }));
      expect(updated.prompt).toBe('new');
      expect(routineOf(await s.run('pause', { routine_id: created.id })).enabled).toBe(false);
      expect(await s.row(created.id)).toEqual({
        ...{ prompt_author: `agent:${s.a}`, enabled: false, paused_by: `agent:${s.a}` },
      });
      expect(routineOf(await s.run('resume', { routine_id: created.id })).enabled).toBe(true);
      const deleteReq = await s.decide('delete', { routine_id: created.id });
      expect(await post(deleteReq)).toEqual({
        status: HTTP_OK,
        body: { ok: true, result: { deleted: created.id } },
      });
      expect(await s.count(s.a)).toBe(0);
      expect(await s.claim(deleteReq.decisionId)).toMatchObject({
        result: { deleted: created.id },
      });
    });

    it("treats another agent's routine as not found", async () => {
      const s = await seed();
      const theirs = routineOf(await s.run('create', NEW_ROUTINE, { agentId: s.other }));
      const missing = refused(HTTP_UNPROCESSABLE, 'not_found: routine not found');
      for (const action of ['update', 'pause', 'resume', 'delete'] as const) {
        const args = { routine_id: theirs.id, ...(action === 'update' ? { name: 'x' } : {}) };
        expect(await s.run(action, args)).toEqual(missing);
      }
      expect(await s.count(s.other)).toBe(1);
    });

    it('replays a claimed create after the age limit with changed arguments, creating once', async () => {
      const s = await seed();
      const req = await s.decide('create', NEW_ROUTINE);
      const first = await post(req);
      const pastLimit = FIRST_EXECUTION_MAX_AGE_SECONDS + AGE_MARGIN_SECONDS;
      await withUserContext(admin, s.userId, (c) =>
        c.query(
          `UPDATE policy.policy_decision SET decided_at = now() - make_interval(secs => $2)
         WHERE id = $1`,
          [req.decisionId, pastLimit],
        ),
      );
      const again = await post({ ...req, arguments: { ...NEW_ROUTINE, name: 'Changed' } });
      expect(again).toEqual(first);
      expect(await s.count(s.a)).toBe(1);
    });

    it('enforces the age limit on a first execution only', async () => {
      const s = await seed();
      const within = FIRST_EXECUTION_MAX_AGE_SECONDS - AGE_MARGIN_SECONDS;
      const beyond = FIRST_EXECUTION_MAX_AGE_SECONDS + AGE_MARGIN_SECONDS;
      expect((await s.run('create', NEW_ROUTINE, { ageSeconds: within })).status).toBe(HTTP_OK);
      expect(await s.run('create', NEW_ROUTINE, { ageSeconds: beyond })).toEqual(
        refused(HTTP_FORBIDDEN, DECISION_EXPIRED_TEXT),
      );
      expect(await s.count(s.a)).toBe(1);
    });

    it('refuses non-allow, superseded, foreign and tampered decisions', async () => {
      const s = await seed();
      const other = ulid();
      await insertAgentPair(admin, other);
      const invalid = refused(HTTP_FORBIDDEN, DECISION_INVALID_TEXT);
      expect(await s.run('create', NEW_ROUTINE, { outcome: 'block' })).toEqual(invalid);
      expect(await s.run('create', NEW_ROUTINE, { superseded: true })).toEqual(invalid);
      // Row-level security hides another user's decision from this user's transaction.
      expect(await s.run('create', NEW_ROUTINE, { ownerId: other })).toEqual(invalid);
      const req = await s.decide('create', NEW_ROUTINE);
      expect(await post({ ...req, arguments: { ...NEW_ROUTINE, cron: '* * * * *' } })).toEqual(
        invalid,
      );
      expect(await s.count(s.a)).toBe(0);
      expect(await s.claim(req.decisionId)).toBeUndefined();
    });

    it('executes create, pause and resume from a routine run: the Guard decided (#544)', async () => {
      const s = await seed();
      const routineRun = { routineRun: true };
      const id = routineOf(await s.run('create', NEW_ROUTINE, routineRun)).id;
      expect(routineOf(await s.run('pause', { routine_id: id }, routineRun)).enabled).toBe(false);
      expect(await s.row(id)).toMatchObject({ enabled: false });
      expect(routineOf(await s.run('resume', { routine_id: id }, routineRun)).enabled).toBe(true);
      expect(await s.row(id)).toMatchObject({ enabled: true });
      expect(await s.count(s.a)).toBe(1);
    });

    it('an unattended resume is refused for a routine the user paused; the user and an attended run may resume it (#544)', async () => {
      const s = await seed();
      const routineRun = { routineRun: true };
      const id = routineOf(await s.run('create', NEW_ROUTINE)).id;
      // the user pauses it (platform-api's user route writes paused_by = 'user')
      await withUserContext(admin, s.userId, (c) =>
        c.query("UPDATE scheduling.routine SET enabled = false, paused_by = 'user' WHERE id = $1", [
          id,
        ]),
      );
      const req = await s.decide('resume', { routine_id: id }, routineRun);
      const text = 'paused_by_user: the user paused this routine; only the user can resume it';
      expect(await post(req)).toEqual(refused(HTTP_UNPROCESSABLE, text));
      expect(await s.row(id)).toMatchObject({ enabled: false });
      expect(await s.claim(req.decisionId)).toBeUndefined();
      // an attended run of the agent may resume it
      expect(routineOf(await s.run('resume', { routine_id: id })).enabled).toBe(true);
    });

    it('an unattended run may resume a routine an agent paused, in a routine run (#544)', async () => {
      const s = await seed();
      const routineRun = { routineRun: true };
      const id = routineOf(await s.run('create', NEW_ROUTINE)).id;
      expect(routineOf(await s.run('pause', { routine_id: id }, routineRun)).enabled).toBe(false);
      expect(await s.row(id)).toMatchObject({ enabled: false, paused_by: 'agent:' + s.a });
      expect(routineOf(await s.run('resume', { routine_id: id }, routineRun)).enabled).toBe(true);
      expect(await s.row(id)).toMatchObject({ enabled: true, paused_by: null });
    });

    it('refuses past the per-user cap without claiming, and the same decision succeeds later', async () => {
      const s = await seed();
      const ids: string[] = [];
      for (let i = 0; i < MAX_ROUTINES_PER_USER; i++) {
        ids.push(routineOf(await s.run('create', NEW_ROUTINE)).id);
      }
      const req = await s.decide('create', NEW_ROUTINE);
      const limit = `limit: at most ${String(MAX_ROUTINES_PER_USER)} routines per user`;
      expect(await post(req)).toEqual(refused(HTTP_UNPROCESSABLE, limit));
      expect(await s.claim(req.decisionId)).toBeUndefined();
      expect((await s.run('delete', { routine_id: ids[0] })).status).toBe(HTTP_OK);
      expect((await post(req)).status).toBe(HTTP_OK);
      expect(await s.count(s.a)).toBe(MAX_ROUTINES_PER_USER);
    });

    it('maps an invalid timezone to an invalid tool error and stores nothing', async () => {
      const s = await seed();
      const req = await s.decide('create', { ...NEW_ROUTINE, timezone: 'Mars/Base' });
      expect(await post(req)).toEqual(refused(HTTP_UNPROCESSABLE, 'invalid: invalid timezone'));
      expect(await s.count(s.a)).toBe(0);
      expect(await s.claim(req.decisionId)).toBeUndefined();
    });
  },
);
