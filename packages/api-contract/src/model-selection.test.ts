import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  Agent,
  EvalGateError,
  ModelOption,
  SetAgentModelRequest,
  SetModelEvalGateBody,
  StaleModelSelectionBody,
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
const EXPECTED_COUNT = 15;

describe('fixture inventory', () => {
  it('maps every fixture on disk', () => {
    const unmapped = listModelSelectionFixtureFiles().filter(
      (f) => !(f in MODEL_SELECTION_FIXTURES),
    );
    expect(unmapped, `unmapped fixtures: ${unmapped.join(', ')}`).toEqual([]);
  });

  it('has every mapped fixture on disk, exactly 15', () => {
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
      models.some((m) => m.default_for.includes('coordinator') && m.default_for.includes('triage')),
    ).toBe(true);
    expect(models.some((m) => m.default_for.length === 0)).toBe(true);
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
    expect(agent.model_provider).toBe('');
    expect(agent.model_id).toBe('');
    expect(agent.version).toBe(request.expected_version + 1);
  });
});

describe('negatives', () => {
  it('rejects half-set requests', () => {
    expect(
      SetAgentModelRequest.safeParse({ provider: 'anthropic', model: '', expected_version: 0 })
        .success,
    ).toBe(false);
    expect(
      SetAgentModelRequest.safeParse({ provider: '', model: 'x', expected_version: 0 }).success,
    ).toBe(false);
  });

  it('rejects default_for as a string', () => {
    const ok = loadModelSelectionFixture('list-models.ok.json').models[0];
    expect(ModelOption.safeParse({ ...ok, default_for: 'triage' }).success).toBe(false);
  });

  it('rejects prefixed task class names', () => {
    expect(TaskClass.safeParse(['TASK', 'CLASS', 'COORDINATOR'].join('_')).success).toBe(false);
    expect(TaskClass.safeParse('COORDINATOR').success).toBe(false);
  });

  it('422 fixtures parse and reject an agent key', () => {
    for (const name of [
      'set-model.422-eval-required.json',
      'set-model.422-eval-failed.json',
    ] as const) {
      const body = loadModelSelectionFixture(name);
      expect(SetModelEvalGateBody.safeParse(body).success).toBe(true);
      const agent = { model_provider: 'a', model_id: 'b', version: 1 };
      expect(SetModelEvalGateBody.safeParse({ ...body, agent }).success).toBe(false);
    }
  });

  it('a 409 response never carries an eval code', () => {
    const body = loadModelSelectionFixture('set-model.409.json');
    for (const value of EvalGateError.options) {
      expect(StaleModelSelectionBody.safeParse({ ...body, code: value }).success).toBe(false);
      expect(StaleModelSelectionBody.safeParse({ ...body, error: value }).success).toBe(false);
    }
    expect(EvalGateError.safeParse(body.code).success).toBe(false);
  });
});
