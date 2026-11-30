import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  Agent,
  AgentReadFailedBody,
  ListModelsResponse,
  ModelOption,
  SetAgentEffort,
  SetAgentModelRequest,
  TaskClass,
} from './index.js';
import {
  MODEL_SELECTION_FIXTURES,
  listModelSelectionFixtureFiles,
  loadModelSelectionFixture,
  type ModelSelectionFixtureName,
} from './fixtures.js';

const names = Object.keys(MODEL_SELECTION_FIXTURES) as ModelSelectionFixtureName[];
const README = readFileSync(
  new URL('../fixtures/model-selection/README.md', import.meta.url),
  'utf8',
);
const EXPECTED_COUNT = 16;
const MODEL_MAX = 256;
const issuesOf = (r: { error?: { issues: { path: PropertyKey[]; code: string }[] } }) =>
  r.error?.issues.map((i) => [i.path.join('.'), i.code]);

describe('fixture inventory', () => {
  it('maps every fixture on disk', () => {
    const unmapped = listModelSelectionFixtureFiles().filter(
      (f) => !(f in MODEL_SELECTION_FIXTURES),
    );
    expect(unmapped, `unmapped fixtures: ${unmapped.join(', ')}`).toEqual([]);
  });

  it('has every mapped fixture on disk, exactly 18', () => {
    const onDisk = listModelSelectionFixtureFiles();
    expect(names.filter((n) => !onDisk.includes(n))).toEqual([]);
    expect(names).toHaveLength(EXPECTED_COUNT);
    expect(onDisk).toHaveLength(EXPECTED_COUNT);
  });

  it('loader rejects names outside the fixture map before reading', () => {
    expect(() =>
      loadModelSelectionFixture('../../package.json' as ModelSelectionFixtureName),
    ).toThrow(/unknown model-selection fixture/);
  });

  it.each(names)('%s parses with its mapped schema', (name) => {
    expect(() => loadModelSelectionFixture(name)).not.toThrow();
  });

  it('README mentions every fixture and its status', () => {
    for (const name of names) {
      const row = README.split('\n').find((line) => line.includes(`\`${name}\``));
      expect(row, `README row for ${name}`).toBeDefined();
      const statusCell = (row ?? '').split('|')[3]?.trim() ?? '';
      const status = MODEL_SELECTION_FIXTURES[name].status;
      if (status === null) expect(statusCell).toMatch(/^request body/);
      else expect(statusCell).toBe(String(status));
    }
  });
});

describe('fixture content', () => {
  it('list-models.ok has coordinator+triage default and an empty default', () => {
    const { models } = loadModelSelectionFixture('list-models.ok.json');
    expect(
      models.some((m) => m.default_for.includes('COORDINATOR') && m.default_for.includes('TRIAGE')),
    ).toBe(true);
    expect(models.some((m) => m.default_for.length === 0)).toBe(true);
  });

  it('list-models.ok carries context_length and pricing on one entry', () => {
    const { models } = loadModelSelectionFixture('list-models.ok.json');
    expect(models[0]?.context_length).toBe(200000);
    expect(models[0]?.pricing).toEqual({ input_per_million: 3, output_per_million: 15 });
    expect(models[1]?.context_length).toBeUndefined();
  });

  it('acknowledged request carries acknowledge; plain request still parses without it', () => {
    expect(loadModelSelectionFixture('set-model.request-acknowledged.json').acknowledge).toBe(true);
    const plain = loadModelSelectionFixture('set-model.request.json');
    expect(plain.acknowledge).toBeUndefined();
    expect(SetAgentModelRequest.safeParse(plain).success).toBe(true);
  });

  it('model-not-available 400 body has the stable code', () => {
    expect(loadModelSelectionFixture('set-model.400-model-not-available.json').code).toBe(
      'model_not_available',
    );
  });

  it('rejects invalid optional model fields', () => {
    const ok = loadModelSelectionFixture('list-models.ok.json').models[0];
    expect(ModelOption.safeParse({ ...ok, context_length: 0 }).success).toBe(false);
    expect(ModelOption.safeParse({ ...ok, context_length: 1.5 }).success).toBe(false);
    expect(
      ModelOption.safeParse({ ...ok, pricing: { input_per_million: -1, output_per_million: 0 } })
        .success,
    ).toBe(false);
    expect(ListModelsResponse.safeParse({ models: [], degraded: true }).success).toBe(true);
    expect(ListModelsResponse.safeParse({ models: [], degraded: 'yes' }).success).toBe(false);
    expect(
      SetAgentModelRequest.safeParse({
        provider: 'a',
        model: 'b',
        expected_version: 1,
        acknowledge: 'true',
      }).success,
    ).toBe(false);
  });

  it('200-noop matches 200', () => {
    expect(loadModelSelectionFixture('set-model.200-noop.json')).toEqual(
      loadModelSelectionFixture('set-model.200.json'),
    );
  });

  it('409 carries an Agent', () => {
    const body = loadModelSelectionFixture('set-model.409.json');
    expect(Agent.safeParse(body.agent).success).toBe(true);
  });

  it('unpin has empty provider and model', () => {
    const body = loadModelSelectionFixture('unpin.request.json');
    expect(body.provider).toBe('');
    expect(body.model).toBe('');
  });
});

describe('unpin response', () => {
  it('unpin.200 is an unpinned Agent with bumped version', () => {
    const agent = loadModelSelectionFixture('unpin.200.json');
    const request = loadModelSelectionFixture('unpin.request.json');
    expect(agent.model_provider).toBeNull();
    expect(agent.model_id).toBeNull();
    expect(agent.version).toBe(request.expected_version + 1);
  });
});

describe('negatives', () => {
  it('rejects half-set requests', () => {
    expect(
      SetAgentModelRequest.safeParse({ provider: 'anthropic', model: '', expected_version: 1 })
        .success,
    ).toBe(false);
    expect(
      SetAgentModelRequest.safeParse({ provider: '', model: 'x', expected_version: 1 }).success,
    ).toBe(false);
  });

  it('rejects expected_version below 1 and accepts 1', () => {
    const base = { provider: 'anthropic', model: 'x' };
    expect(SetAgentModelRequest.safeParse({ ...base, expected_version: 0 }).success).toBe(false);
    expect(SetAgentModelRequest.safeParse({ ...base, expected_version: -1 }).success).toBe(false);
    expect(SetAgentModelRequest.safeParse({ ...base, expected_version: 1 }).success).toBe(true);
  });

  it('bounds model at 256 characters', () => {
    const req = (model: string) => ({ provider: 'anthropic', model, expected_version: 1 });
    expect(SetAgentModelRequest.safeParse(req('m'.repeat(MODEL_MAX))).success).toBe(true);
    expect(SetAgentModelRequest.safeParse(req('m'.repeat(MODEL_MAX + 1))).success).toBe(false);
  });

  it('reports a bad version alongside a half-set request, as zod 3 did', () => {
    const req = { provider: 'anthropic', model: '', expected_version: 1.5 };
    expect(issuesOf(SetAgentModelRequest.safeParse(req))).toEqual([
      ['expected_version', 'invalid_type'],
      ['', 'custom'],
    ]);
  });

  it('still accepts unpin at version 1', () => {
    expect(
      SetAgentModelRequest.safeParse({ provider: '', model: '', expected_version: 1 }).success,
    ).toBe(true);
  });

  it('502 read-failed fixture parses and rejects other shapes', () => {
    const body = loadModelSelectionFixture('set-model.502-read-failed.json');
    expect(AgentReadFailedBody.safeParse(body).success).toBe(true);
    expect(AgentReadFailedBody.safeParse({ ...body, code: 'registry_unavailable' }).success).toBe(
      false,
    );
    expect(AgentReadFailedBody.safeParse({ ...body, extra: 1 }).success).toBe(false);
    expect(AgentReadFailedBody.safeParse({ code: body.code }).success).toBe(false);
  });

  it('rejects default_for as a string', () => {
    const ok = loadModelSelectionFixture('list-models.ok.json').models[0];
    expect(ModelOption.safeParse({ ...ok, default_for: 'triage' }).success).toBe(false);
  });

  it('rejects prefixed task class names', () => {
    expect(TaskClass.safeParse(['TASK', 'CLASS', 'COORDINATOR'].join('_')).success).toBe(false);
    expect(TaskClass.safeParse('coordinator').success).toBe(false);
    expect(TaskClass.safeParse('COORDINATOR').success).toBe(true);
  });
});

describe('effort', () => {
  const agent = {
    id: 'a',
    handle: 'h',
    status: 'active',
    title: '',
    description: '',
    instructions: '',
    modelClass: 'coordinator',
    version: 1,
    model_provider: null,
    model_id: null,
  };

  it.each(['low', 'medium', 'high', null])('accepts effort %s', (effort) => {
    expect(SetAgentEffort.safeParse({ effort, expected_version: 1 }).success).toBe(true);
    expect(Agent.parse({ ...agent, effort }).effort).toBe(effort);
  });

  it.each([
    ['unknown level', { effort: 'max', expected_version: 1 }],
    ['missing effort', { expected_version: 1 }],
    ['version below 1', { effort: 'low', expected_version: 0 }],
    ['unknown key', { effort: 'low', expected_version: 1, model: 'm' }],
  ])('rejects a request with %s', (_name, body) => {
    expect(SetAgentEffort.safeParse(body).success).toBe(false);
  });

  it('keeps supports_effort on a model and still parses an agent without effort', () => {
    const model = { provider: 'p', model: 'm', display_name: 'M', default_for: [] };
    expect(ModelOption.parse({ ...model, supports_effort: false }).supports_effort).toBe(false);
    expect(ModelOption.safeParse({ ...model, supports_effort: 'yes' }).success).toBe(false);
    expect(Agent.parse(agent)).toEqual(agent);
  });
});
