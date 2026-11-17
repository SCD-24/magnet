import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { configSchema, retrievalSettings } from '../config.js';
import { wantedModel } from './embedding-model.js';

const USER = '01J0000000000000000000000A';
const deployment = retrievalSettings(
  configSchema.parse({ RETRIEVAL_EMBEDDING_MODEL: 'openrouter:vendor/embed:v1' }),
);
const noDeployment = retrievalSettings(configSchema.parse({}));

/** A client whose setting query returns `rows`. */
function clientWith(rows: object[]) {
  const query = vi.fn().mockResolvedValue({ rows });
  return { c: { query } as unknown as pg.ClientBase, query };
}

const row = (embeddings: string, provider: string | null = null, model: string | null = null) => ({
  embeddings,
  provider,
  model,
});

describe('wantedModel', () => {
  it('gives no model to a user without a setting row, even when the deployment has one', async () => {
    const { c, query } = clientWith([]);
    expect(await wantedModel(c, USER, deployment)).toBeUndefined();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('memory.retrieval_setting'), [USER]);
  });

  it("gives no model for 'off'", async () => {
    expect(await wantedModel(clientWith([row('off')]).c, USER, deployment)).toBeUndefined();
  });

  it("follows the deployment's model for 'default'", async () => {
    expect(await wantedModel(clientWith([row('default')]).c, USER, deployment)).toEqual({
      provider: 'openrouter',
      model: 'vendor/embed:v1',
      name: 'openrouter:vendor/embed:v1',
    });
    expect(await wantedModel(clientWith([row('default')]).c, USER, noDeployment)).toBeUndefined();
  });

  it("takes the row's provider and model for 'custom'", async () => {
    const custom = row('custom', 'openrouter', 'vendor/other');
    expect(await wantedModel(clientWith([custom]).c, USER, noDeployment)).toEqual({
      provider: 'openrouter',
      model: 'vendor/other',
      name: 'openrouter:vendor/other',
    });
  });
});
