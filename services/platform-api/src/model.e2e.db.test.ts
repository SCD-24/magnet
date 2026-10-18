/**
 * Model selection end to end on real Postgres: the real platform-api routes, agent-registry and
 * model-gateway handlers, the real Vault credential store and the real provider SDK adapters,
 * with only Vault and the model providers stubbed (127.0.0.1). Needs a migrated DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { startE2E } from './model-e2e-harness.js';
import type { E2E, E2EUser } from './model-e2e-harness.js';

type Harness = E2E & { stop(): Promise<void> };

interface AgentBody {
  version: number | null;
  model_provider: string | null;
  model_id: string | null;
  effective_model: { provider: string; model: string; source: string; status: string } | null;
}

describe.skipIf(!process.env.DATABASE_URL)('model selection end to end', () => {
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

  const keyOf = (provider: string): string => `sk-${provider}-${ulid()}`;
  const connect = async (user: E2EUser, provider: string): Promise<string> => {
    const key = keyOf(provider);
    const res = await e2e.connectKey(user, provider, key);
    expect(res.status).toBe(200);
    return key;
  };
  const agentOf = async (user: E2EUser): Promise<AgentBody> => {
    const res = await e2e.api(user, 'GET', `/v1/agents/${String(user.agentId)}`);
    expect(res.status).toBe(200);
    return (await res.json()) as AgentBody;
  };
  const putModel = async (
    user: E2EUser,
    provider: string,
    model: string,
    extra: Record<string, unknown> = {},
  ): Promise<Response> => {
    const { version } = await agentOf(user);
    return e2e.api(user, 'PUT', `/v1/agents/${String(user.agentId)}/model`, {
      provider,
      model,
      expected_version: version,
      ...extra,
    });
  };
  const pin = async (user: E2EUser, provider: string, model: string): Promise<void> => {
    const res = await putModel(user, provider, model, { acknowledge: true });
    expect(res.status).toBe(200);
  };

  describe('1. new-user journey', () => {
    it('signs in, connects a key, sees the default model, chats and sees usage', async () => {
      const user = await e2e.signIn();
      expect(user.me.agentBootstrap).toBe('created');
      expect(user.me.modelProvidersReady).toBe(false);
      expect(user.agentId).not.toBeNull();

      const before = await agentOf(user);
      expect(before.effective_model).toMatchObject({
        source: 'default',
        status: 'provider_not_connected',
      });

      const key = await connect(user, 'anthropic');
      const me = (await (await e2e.api(user, 'GET', '/v1/me')).json()) as Record<string, unknown>;
      expect(me.modelProvidersReady).toBe(true);

      const models = (await (await e2e.api(user, 'GET', '/v1/models')).json()) as {
        models: { provider: string; model: string }[];
      };
      expect(models.models.map((m) => m.model)).toContain('claude-sonnet-4-5');
      expect(models.models.every((m) => m.provider === 'anthropic')).toBe(true);

      const after = await agentOf(user);
      expect(after.effective_model).toEqual({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        source: 'default',
        status: 'ok',
      });

      const run = await e2e.runStep(user);
      expect(run.error).toBeUndefined();
      expect(run.kind).toBe('replied');
      const [call] = e2e.provider.calls('anthropic', 'generate');
      expect(call?.apiKey).toBe(key);
      expect(call?.body).toMatchObject({ model: 'claude-sonnet-4-5' });

      const usage = await e2e.usage(user);
      expect(usage.totals).toMatchObject({ calls: 1, input_tokens: 10, output_tokens: 5 });
      expect(usage.by_model.map((m) => m.model)).toEqual(['claude-sonnet-4-5']);
      e2e.assertNoOutbound();
    });
  });

  describe('2. per-agent routing', () => {
    it('refuses an unacknowledged change with eval_required, then pins once acknowledged', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      const key = await connect(user, 'openai');

      const refused = await putModel(user, 'openai', 'gpt-5');
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ code: 'eval_required' });
      expect((await agentOf(user)).model_id).toBeNull();

      const ok = await putModel(user, 'openai', 'gpt-5', { acknowledge: true });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ model_provider: 'openai', model_id: 'gpt-5' });
      expect((await agentOf(user)).effective_model).toEqual({
        provider: 'openai',
        model: 'gpt-5',
        source: 'agent',
        status: 'ok',
      });

      const run = await e2e.runStep(user);
      expect(run.error).toBeUndefined();
      expect(e2e.provider.calls('anthropic', 'generate')).toHaveLength(0);
      const [call] = e2e.provider.calls('openai', 'generate');
      expect(call?.apiKey).toBe(key);
      expect(call?.body).toMatchObject({ model: 'gpt-5' });
      expect((await e2e.usage(user)).by_model.map((m) => m.model)).toEqual(['gpt-5']);
    });

    it('answers eval_failed when the next version has a failed eval', async () => {
      const user = await e2e.signIn();
      await connect(user, 'openai');
      const { version } = await agentOf(user);
      await e2e.adminPool.query(
        `INSERT INTO registry.definition_eval (agent_id, version, owner_id, passed)
         VALUES ($1, $2, $3, false)`,
        [user.agentId, Number(version) + 1, user.userId],
      );
      const res = await putModel(user, 'openai', 'gpt-5', { acknowledge: true });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'eval_failed' });
      expect((await agentOf(user)).model_id).toBeNull();
    });

    it('answers model_not_available for a model outside the connected catalogue', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      const unknown = await putModel(user, 'anthropic', 'claude-does-not-exist', {
        acknowledge: true,
      });
      expect(unknown.status).toBe(400);
      expect(await unknown.json()).toMatchObject({ code: 'model_not_available' });
      const unconnected = await putModel(user, 'openai', 'gpt-5', { acknowledge: true });
      expect(unconnected.status).toBe(400);
      expect(await unconnected.json()).toMatchObject({ code: 'model_not_available' });
      expect((await agentOf(user)).model_id).toBeNull();
    });

    it("never lets one user pin or read another user's agent", async () => {
      const owner = await e2e.signIn();
      const other = await e2e.signIn();
      await connect(other, 'openai');
      const res = await e2e.api(other, 'PUT', `/v1/agents/${String(owner.agentId)}/model`, {
        provider: 'openai',
        model: 'gpt-5',
        expected_version: 1,
        acknowledge: true,
      });
      expect([403, 404]).toContain(res.status);
      expect((await agentOf(owner)).model_id).toBeNull();
    });

    it('unpins back to the class default', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      await connect(user, 'openai');
      await pin(user, 'openai', 'gpt-5');
      const res = await putModel(user, '', '', { acknowledge: true });
      expect(res.status).toBe(200);
      const agent = await agentOf(user);
      expect(agent.model_id).toBeNull();
      expect(agent.effective_model).toMatchObject({ provider: 'anthropic', source: 'default' });
      const run = await e2e.runStep(user);
      expect(run.error).toBeUndefined();
      expect(e2e.provider.calls('anthropic', 'generate')).toHaveLength(1);
      expect(e2e.provider.calls('openai', 'generate')).toHaveLength(0);
    });

    it('routes the triage class to the cheap default and coordinator to the frontier one', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      expect((await e2e.runStep(user, { modelClass: 'triage' })).error).toBeUndefined();
      expect((await e2e.runStep(user, { modelClass: 'coordinator' })).error).toBeUndefined();
      const models = e2e.provider
        .calls('anthropic', 'generate')
        .map((c) => (c.body as { model: string }).model);
      expect(models).toEqual(['claude-haiku-4-5', 'claude-sonnet-4-5']);
    });
  });

  describe('3. a missing provider is never silently swapped', () => {
    it('fails closed when the pinned provider is disconnected, without calling another provider', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      await connect(user, 'openai');
      await pin(user, 'openai', 'gpt-5');
      const gone = await e2e.api(user, 'DELETE', '/v1/model-providers/openai');
      expect(gone.status).toBeLessThan(300);

      expect((await agentOf(user)).effective_model).toMatchObject({
        provider: 'openai',
        model: 'gpt-5',
        source: 'agent',
        status: 'provider_not_connected',
      });
      e2e.provider.requests.length = 0;
      const run = await e2e.runStep(user);
      expect(String(run.error)).toContain('provider_not_connected');
      expect(e2e.provider.calls(undefined, 'generate')).toHaveLength(0);
      expect(e2e.sleeps).toEqual([]);
      expect((await e2e.usage(user)).totals.calls).toBe(0);
    });

    it('refuses a pinned model outside the allowlist once its provider is disconnected', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      await connect(user, 'openai');
      await pin(user, 'anthropic', 'claude-opus-4-1');
      expect((await e2e.api(user, 'DELETE', '/v1/model-providers/anthropic')).status).toBeLessThan(
        300,
      );
      expect((await agentOf(user)).effective_model).toMatchObject({
        provider: 'anthropic',
        status: 'provider_not_connected',
      });
      e2e.provider.requests.length = 0;
      const run = await e2e.runStep(user);
      expect(String(run.error)).toContain('model not allowed');
      expect(e2e.provider.calls(undefined, 'generate')).toHaveLength(0);
    });

    it('reports needs_reauth for an expired subscription and does not call the provider', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      // Store an OpenAI subscription credential awaiting re-authentication, next to the Anthropic key.
      const secret = [...e2e.vault.secrets.keys()].find((k) => k.includes(user.userId));
      expect(secret).toBeDefined();
      const path = String(secret).replace(/anthropic$/, 'openai');
      e2e.vault.secrets.set(path, {
        kind: 'subscription',
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: Date.now() - 1000,
        label: 'ChatGPT',
        connectedAt: Date.now(),
        status: 'needs_reauth',
      });
      const resolved = await e2e.gateway.models.resolveModel({
        userId: user.userId,
        taskClass: 2,
        provider: 'openai',
        model: 'gpt-5',
      });
      expect(resolved.status).toBe(3);
      e2e.provider.requests.length = 0;
      const run = await e2e.runStep(user, { model: { provider: 'openai', id: 'gpt-5' } });
      expect(String(run.error)).toContain('provider_needs_reauth');
      expect(e2e.provider.calls(undefined, 'generate')).toHaveLength(0);
    });
  });

  describe('4. failover through the real adapters', () => {
    it('fails the class default over to the next connected provider after the backoff', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      const openaiKey = await connect(user, 'openai');
      e2e.provider.script('anthropic', { status: 500 }, { status: 500 }, { status: 500 });
      e2e.provider.script('openai', { text: 'from the fallback' });

      const run = await e2e.runStep(user);
      expect(run.error).toBeUndefined();
      expect(e2e.sleeps).toEqual([500, 1000]);
      expect(e2e.provider.calls('anthropic', 'generate')).toHaveLength(3);
      const [fallback] = e2e.provider.calls('openai', 'generate');
      expect(fallback?.apiKey).toBe(openaiKey);
      expect((await e2e.usage(user)).by_model.map((m) => m.model)).toEqual(['gpt-5']);
    });

    it('does not fail over a pinned model: it surfaces the provider outage', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      await connect(user, 'openai');
      await pin(user, 'anthropic', 'claude-opus-4-1');
      e2e.provider.script('anthropic', { status: 503 }, { status: 503 }, { status: 503 });
      const run = await e2e.runStep(user);
      expect(run.error).toBeDefined();
      expect(e2e.provider.calls('openai', 'generate')).toHaveLength(0);
      expect(e2e.sleeps).toEqual([500, 1000]);
      expect((await e2e.usage(user)).totals.calls).toBe(0);
    });

    it('retries a rate limit with backoff on the same provider and recovers', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      await connect(user, 'openai');
      e2e.provider.script('anthropic', { status: 429 });
      const run = await e2e.runStep(user);
      expect(run.error).toBeUndefined();
      expect(e2e.sleeps).toEqual([500]);
      expect(e2e.provider.calls('anthropic', 'generate')).toHaveLength(2);
      expect(e2e.provider.calls('openai', 'generate')).toHaveLength(0);
    });

    it('does not fail over on an authentication failure', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      await connect(user, 'openai');
      e2e.provider.script('anthropic', { status: 401 }, { status: 401 });
      const run = await e2e.runStep(user);
      expect(run.error).toBeDefined();
      expect(e2e.provider.calls('openai', 'generate')).toHaveLength(0);
    });
  });

  describe('5. cost reaches the usage API', () => {
    const SONNET = 'anthropic/claude-sonnet-4.5';

    it('prices OpenRouter calls from the warm catalogue and sums rounds', async () => {
      const user = await e2e.signIn();
      await connect(user, 'openrouter');
      await pin(user, 'openrouter', SONNET);
      const listed = await e2e.api(user, 'GET', '/v1/models');
      expect(listed.status).toBe(200);

      e2e.provider.script(
        'openrouter',
        { inputTokens: 1000, outputTokens: 500 },
        { inputTokens: 2000, outputTokens: 100 },
        { inputTokens: 10, outputTokens: 10 },
      );
      for (let i = 0; i < 3; i += 1) {
        expect((await e2e.runStep(user)).error).toBeUndefined();
      }
      // $3 / $15 per million tokens = 3 / 15 micro-dollars per token.
      const expected = 1000 * 3 + 500 * 15 + (2000 * 3 + 100 * 15) + (10 * 3 + 10 * 15);
      const usage = await e2e.usage(user);
      expect(usage.totals).toMatchObject({
        calls: 3,
        input_tokens: 3010,
        output_tokens: 610,
        cost_usd_micros: expected,
        cost_complete: true,
      });
      expect(usage.by_model).toHaveLength(1);
      expect(usage.by_model[0]).toMatchObject({
        model: SONNET,
        calls: 3,
        cost_usd_micros: expected,
      });
    });

    it('reports an incomplete cost when the catalogue was cold at call time', async () => {
      const cold = await startE2E();
      try {
        const user = await cold.signIn();
        const res = await cold.connectKey(user, 'openrouter', keyOf('openrouter'));
        expect(res.status).toBe(200);
        const { version } = (await (
          await cold.api(user, 'GET', `/v1/agents/${String(user.agentId)}`)
        ).json()) as AgentBody;
        // Pin straight through the registry: the PUT route would warm the catalogue to validate.
        await cold.registry.admin.setAgentModel({
          userId: user.userId,
          agentId: String(user.agentId),
          provider: 'openrouter',
          model: SONNET,
          expectedVersion: version ?? 1,
          acknowledge: true,
        });
        cold.provider.script('openrouter', { inputTokens: 1000, outputTokens: 500 });
        expect((await cold.runStep(user)).error).toBeUndefined();
        const usage = await cold.usage(user);
        expect(usage.totals).toMatchObject({ calls: 1, cost_usd_micros: 0, cost_complete: false });
      } finally {
        await cold.stop();
      }
    });

    // Pre-suspension rounds are dropped today; #227 fixes that and turns this into a real test.
    it.todo('counts usage written before a suspension in the same window (#227)');
  });
});
