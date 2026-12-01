import { describe, expect, it } from 'vitest';
// Relative import for the same reason as first-party-tool-schemas.test.ts.
import { FIRST_PARTY_TOOL_SEEDS } from '../../../../packages/api-contract/src/first-party-tools.js';
import { inputProblem } from './arguments.js';

const JSON_PATH_MAX = 200;
const URL_ = 'https://a.b';

const fetchSchema = (): unknown => {
  const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'web_fetch');
  const actions = seed?.schema.actions as Record<string, { input_schema: unknown }>;
  return actions['fetch']?.input_schema;
};

describe('web_fetch.fetch json_path argument (Refs #884)', () => {
  it('accepts a string up to the length cap, alone or with paging', () => {
    expect(inputProblem(fetchSchema(), { url: URL_, json_path: 'items[*].{id}' })).toBeUndefined();
    expect(
      inputProblem(fetchSchema(), {
        url: URL_,
        json_path: 'a'.repeat(JSON_PATH_MAX),
        offset: 10,
        max_chars: 100,
      }),
    ).toBeUndefined();
  });

  it.each([
    ['a number', { url: URL_, json_path: 1 }],
    ['an array', { url: URL_, json_path: ['a'] }],
    ['a string over the cap', { url: URL_, json_path: 'a'.repeat(JSON_PATH_MAX + 1) }],
  ])('rejects json_path as %s', (_name, input) => {
    expect(inputProblem(fetchSchema(), input)).toBeDefined();
  });
});
