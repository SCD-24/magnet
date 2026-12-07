/**
 * Model selection end to end on real Postgres, failure side: Vault outages, cross-tenant
 * isolation and concurrency. Same stack as model.e2e.db.test.ts (real routes, registry,
 * gateway, Vault store and provider adapters; only Vault and the providers are stubbed).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { NEGATIVE_CACHE_TTL_MS } from '../../../../services/model-gateway/src/vault.js';
import { startE2E } from './model-e2e-harness.js';
import type { E2E, E2EUser } from './model-e2e-harness.js';

type Harness = E2E & { stop(): Promise<void> };

interface AgentBody {
  version: number | null;
  model_provider: string | null;
  model_id: string | null;
}

describe.skipIf(!process.env.DATABASE_URL)('model selection failures end to end', () => {
  let e2e: Harness;
  beforeAll(async () => {
    e2e = await startE2E();
  });
  afterAll(async () => {
    await e2e.stop();
  });
  beforeEach(() => {
    e2e.reset();
  });

  const connect = async (user: E2EUser, provider: string): Promise<string> => {
    const key = `sk-${provider}-${ulid()}`;
    expect((await e2e.connectKey(user, provider, key)).status).toBe(200);
    return key;
  };
  const agentOf = async (user: E2EUser, agentId = user.agentId): Promise<AgentBody> => {
    const res = await e2e.api(user, 'GET', `/v1/agents/${String(agentId)}`);
    expect(res.status).toBe(200);
    return (await res.json()) as AgentBody;
  };
  const putModel = async (
    user: E2EUser,
    agentId: string,
    provider: string,
    model: string,
    version: number,
  ): Promise<Response> =>
    e2e.api(user, 'PUT', `/v1/agents/${agentId}/model`, {
      provider,
      model,
      expected_version: version,
      acknowledge: true,
    });
  const generateCalls = (): number => e2e.provider.calls(undefined, 'generate').length;

  describe('6. Vault failures fail closed', () => {
    it('answers 503 and calls no provider when Vault is down for an uncached credential', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      e2e.vault.mode = 'unavailable';
      // ListModels never trusts a cached miss, so it fails closed at once.
      expect((await e2e.api(user, 'GET', '/v1/models')).status).toBe(503);
      e2e.advanceStoreClock(NEGATIVE_CACHE_TTL_MS + 1);

      const run = await e2e.runStep(user);
      expect(String(run.error)).toContain('vault unavailable');
      expect(generateCalls()).toBe(0);
      expect((await e2e.api(user, 'GET', '/v1/models')).status).toBe(503);
      expect((await e2e.usage(user)).totals.calls).toBe(0);
    });

    it('treats a Vault route 404 as an outage, not as a disconnected provider', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      e2e.vault.mode = 'route-404';
      e2e.advanceStoreClock(NEGATIVE_CACHE_TTL_MS + 1);

      const run = await e2e.runStep(user);
      expect(String(run.error)).toContain('vault unavailable');
      expect(String(run.error)).not.toContain('provider_not_connected');
      expect(generateCalls()).toBe(0);
      expect((await e2e.api(user, 'GET', '/v1/models')).status).toBe(503);
    });

    it('treats a missing secret as not connected, unlike an outage', async () => {
      const user = await e2e.signIn();
      e2e.vault.mode = 'not-found';
      const run = await e2e.runStep(user);
      expect(String(run.error)).toContain('provider_not_connected');
      expect(generateCalls()).toBe(0);
    });

    it('keeps serving from cache while Vault is down when every provider credential is cached', async () => {
      const user = await e2e.signIn();
      const key = await connect(user, 'anthropic');
      await connect(user, 'openai');
      await connect(user, 'openrouter');
      e2e.vault.mode = 'unavailable';

      const run = await e2e.runStep(user);
      expect(run.error).toBeUndefined();
      expect(e2e.provider.calls('anthropic', 'generate').at(-1)?.apiKey).toBe(key);
    });

    it('fails closed during an outage when a provider has no cached credential, even if another does', async () => {
      // A "not connected" miss is trusted for NEGATIVE_CACHE_TTL_MS; once it has expired, an outage fails closed.
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      expect((await e2e.runStep(user)).error).toBeUndefined();
      e2e.vault.mode = 'unavailable';
      e2e.advanceStoreClock(NEGATIVE_CACHE_TTL_MS + 1);
      const before = generateCalls();

      const run = await e2e.runStep(user);
      expect(String(run.error)).toContain('vault unavailable');
      expect(generateCalls()).toBe(before);
    });

    it('recovers as soon as Vault is back', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      e2e.vault.mode = 'unavailable';
      e2e.advanceStoreClock(NEGATIVE_CACHE_TTL_MS + 1);
      expect((await e2e.runStep(user)).error).toBeDefined();
      e2e.vault.mode = 'normal';
      expect((await e2e.runStep(user)).error).toBeUndefined();
    });

    it('leaks neither API keys nor prompt text into captured logs', async () => {
      const user = await e2e.signIn();
      const key = await connect(user, 'anthropic');
      const secretPrompt = `prompt-secret-${ulid()}`;
      expect((await e2e.runStep(user, { userText: secretPrompt })).error).toBeUndefined();
      e2e.provider.script('anthropic', ...Array.from({ length: 5 }, () => ({ status: 500 })));
      expect((await e2e.runStep(user, { userText: secretPrompt })).error).toBeDefined();
      const cold = await e2e.signIn();
      const coldKey = await connect(cold, 'anthropic');
      e2e.vault.mode = 'unavailable';
      await e2e.runStep(cold, { userText: secretPrompt });

      const logs = e2e.logs.text();
      expect(logs.length).toBeGreaterThan(0);
      for (const secret of [key, coldKey, secretPrompt, e2e.vault.token]) {
        expect(logs).not.toContain(secret);
      }
    });
  });

  describe('7. cross-tenant isolation', () => {
    it('never crosses interleaved keys between users of the same provider', async () => {
      const users = await Promise.all(Array.from({ length: 4 }, () => e2e.signIn()));
      const keys = await Promise.all(users.map((u) => connect(u, 'anthropic')));
      const marks = users.map((u) => `mark-${u.userId}`);

      const runs = await Promise.all(
        [...users, ...users].map((u, i) =>
          e2e.runStep(u, { userText: marks[i % users.length] ?? '' }),
        ),
      );
      for (const r of runs) expect(r.error).toBeUndefined();

      const calls = e2e.provider.calls('anthropic', 'generate');
      expect(calls).toHaveLength(8);
      for (const call of calls) {
        const owner = marks.findIndex((m) => JSON.stringify(call.body).includes(m));
        expect(owner).toBeGreaterThanOrEqual(0);
        expect(call.apiKey).toBe(keys[owner]);
      }
      for (const u of users) expect((await e2e.usage(u)).totals.calls).toBe(2);
    });

    it("answers 404 for another tenant's agent, model change and usage", async () => {
      const owner = await e2e.signIn();
      const other = await e2e.signIn();
      await connect(owner, 'openai');
      await connect(other, 'openai');
      const agentId = String(owner.agentId);

      expect((await e2e.api(other, 'GET', `/v1/agents/${agentId}`)).status).toBe(404);
      expect((await putModel(other, agentId, 'openai', 'gpt-5', 1)).status).toBe(404);
      expect((await e2e.api(other, 'GET', `/v1/agents/${agentId}/usage`)).status).toBe(404);
      expect((await agentOf(owner)).model_id).toBeNull();
    });

    it("refuses a forged usage row of another tenant and keeps the owner's usage", async () => {
      const owner = await e2e.signIn();
      const other = await e2e.signIn();
      await connect(owner, 'anthropic');
      expect((await e2e.runStep(owner)).error).toBeUndefined();
      const before = await e2e.usage(owner);

      // A row naming the owner's agent but belonging to another tenant, written the way
      // event ingestion writes events: as its service role, under the other tenant's context.
      // ingestion_insert_types (0112) admits only message.received, so the row is refused.
      const forged = e2e.asRole('event_ingestion_writer', other.userId, (c) =>
        c.query(
          `INSERT INTO event_log.event
             (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, $2, $3, 'step.model_call', $4, now(), $5, 'forged', 'untrusted')`,
          [
            ulid(),
            owner.agentId,
            ulid(),
            JSON.stringify({ model: 'forged-model', inputTokens: 999999, outputTokens: 999999 }),
            other.userId,
          ],
        ),
      );
      await expect(forged).rejects.toMatchObject({ code: '42501' });
      const after = await e2e.usage(owner);
      expect(after.totals).toEqual(before.totals);
      expect(after.by_model.map((m) => m.model)).not.toContain('forged-model');
    });

    it("keeps one user's disconnect from touching another user's credential", async () => {
      const a = await e2e.signIn();
      const b = await e2e.signIn();
      await connect(a, 'openai');
      const keyB = await connect(b, 'openai');
      expect((await e2e.runStep(a)).error).toBeUndefined();
      expect((await e2e.runStep(b)).error).toBeUndefined();

      expect((await e2e.api(a, 'DELETE', '/v1/model-providers/openai')).status).toBeLessThan(300);
      const runA = await e2e.runStep(a);
      expect(String(runA.error)).toContain('provider_not_connected');
      const runB = await e2e.runStep(b);
      expect(runB.error).toBeUndefined();
      expect(e2e.provider.calls('openai', 'generate').at(-1)?.apiKey).toBe(keyB);
      expect(
        [...e2e.vault.secrets.keys()].filter((k) => k.includes(b.userId) && k.endsWith('openai')),
      ).toHaveLength(1);
    });
  });

  describe('8. concurrency', () => {
    it('creates exactly one Assistant from 8 parallel first sign-ins', async () => {
      const subject = ulid();
      const user: E2EUser = {
        subject,
        authorization: `Bearer good-${subject}`,
        userId: '',
        agentId: null,
        me: {},
      };
      const replies = await Promise.all(
        Array.from({ length: 8 }, () => e2e.api(user, 'GET', '/v1/me')),
      );
      const bodies = await Promise.all(
        replies.map((r) => r.json() as Promise<Record<string, unknown>>),
      );
      expect(replies.map((r) => r.status)).toEqual(Array(8).fill(200));
      const userId = String(bodies[0]?.userId);
      const agentIds = new Set(bodies.map((b) => b.defaultAgentId).filter((id) => id !== null));
      expect(agentIds.size).toBe(1);
      const count = await e2e.asRole('registry_service', userId, (c) =>
        c.query<{ n: string }>(
          'SELECT count(*)::text AS n FROM registry.agent WHERE owner_id = $1',
          [userId],
        ),
      );
      expect(count.rows[0]?.n).toBe('1');
    });

    it('lets one of 8 parallel model changes win and answers 409 version_conflict to the rest', async () => {
      const user = await e2e.signIn();
      await connect(user, 'openai');
      await connect(user, 'anthropic');
      const { version } = await agentOf(user);
      const targets: [string, string][] = [
        ['openai', 'gpt-5'],
        ['openai', 'gpt-5-mini'],
        ['anthropic', 'claude-opus-4-1'],
        ['anthropic', 'claude-haiku-4-5'],
      ];
      const replies = await Promise.all(
        Array.from({ length: 8 }, (_, i) => {
          const [provider, model] = targets[i % targets.length] ?? ['openai', 'gpt-5'];
          return putModel(user, String(user.agentId), provider, model, Number(version));
        }),
      );
      const statuses = replies.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
      for (const r of replies.filter((x) => x.status === 409)) {
        expect(await r.json()).toMatchObject({ code: 'version_conflict' });
      }
      expect((await agentOf(user)).version).toBe(Number(version) + 1);
    });

    it('answers a duplicate delivery of the same task with one reply and one model call', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      const taskId = ulid();
      const runs = await Promise.all([
        e2e.runStep(user, { taskId }),
        e2e.runStep(user, { taskId }),
      ]);
      for (const r of runs) expect(r.error).toBeUndefined();

      const events = await e2e.asRole('platform_api_reader', user.userId, (c) =>
        c.query<{ type: string; n: string }>(
          `SELECT type, count(*)::text AS n FROM event_log.event
            WHERE task_id = $1 AND type IN ('step.model_call', 'agent.reply') GROUP BY type`,
          [taskId],
        ),
      );
      const byType = Object.fromEntries(events.rows.map((r) => [r.type, r.n]));
      expect(byType).toEqual({ 'step.model_call': '1', 'agent.reply': '1' });
      expect((await e2e.usage(user)).totals.calls).toBe(1);
    });
  });
});
