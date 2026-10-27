/**
 * Model selection end to end on real Postgres, degraded provider catalogue: a cold catalogue that
 * cannot be read answers 503 (retry) instead of the permanent-looking 400 model_not_available, and
 * the agent read still succeeds with effective_model null. Same stack as model.e2e.db.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { startE2E } from './model-e2e-harness.js';
import type { E2E, E2EUser } from './model-e2e-harness.js';

type Harness = E2E & { stop(): Promise<void> };

interface AgentBody {
  version: number | null;
  model_id: string | null;
  effective_model: unknown;
}

describe.skipIf(!process.env.DATABASE_URL)('model selection with a degraded catalogue', () => {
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

  const connect = async (user: E2EUser, provider: string): Promise<void> => {
    const res = await e2e.connectKey(user, provider, `sk-${provider}-${ulid()}`);
    expect(res.status).toBe(200);
  };
  const agentOf = async (user: E2EUser): Promise<AgentBody> => {
    const res = await e2e.api(user, 'GET', `/v1/agents/${String(user.agentId)}`);
    expect(res.status).toBe(200);
    return (await res.json()) as AgentBody;
  };
  const putModel = async (user: E2EUser, provider: string, model: string): Promise<Response> =>
    e2e.api(user, 'PUT', `/v1/agents/${String(user.agentId)}/model`, {
      provider,
      model,
      expected_version: (await agentOf(user)).version,
      acknowledge: true,
    });

  describe('2. per-agent routing', () => {
    it('answers 503, not model_not_available, while the catalogue is down; then pins on retry', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      e2e.provider.setCatalogue('anthropic', 503);

      const down = await putModel(user, 'anthropic', 'claude-opus-4-1');
      expect(down.status).toBe(503);
      expect(await down.json()).toMatchObject({ code: 'unavailable' });
      expect((await agentOf(user)).model_id).toBeNull();

      e2e.provider.setCatalogue('anthropic', [{ id: 'claude-opus-4-1' }]);
      expect((await putModel(user, 'anthropic', 'claude-opus-4-1')).status).toBe(200);
    });

    it('keeps 400 model_not_available when the catalogue is healthy but lacks the model', async () => {
      const user = await e2e.signIn();
      await connect(user, 'anthropic');
      const res = await putModel(user, 'anthropic', 'claude-does-not-exist');
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'model_not_available' });
    });
  });

  describe('3. a missing provider is never silently swapped', () => {
    it('reads the agent with effective_model null and calls no provider while the catalogue is down', async () => {
      const user = await e2e.signIn();
      await connect(user, 'openrouter');
      e2e.provider.setCatalogue('openrouter', [{ id: 'vendor/custom' }]);
      expect((await putModel(user, 'openrouter', 'vendor/custom')).status).toBe(200);

      // Reconnecting with a new key gives a cold gateway cache; the catalogue is now down.
      await connect(user, 'openrouter');
      e2e.provider.setCatalogue('openrouter', 503);
      e2e.provider.requests.length = 0;
      expect((await agentOf(user)).effective_model).toBeNull();
      expect(e2e.provider.calls(undefined, 'generate')).toHaveLength(0);
    });
  });
});
