import { describe, expect, it } from 'vitest';
// Relative import: agent-worker does not depend on @magnet/api-contract (see first-party-tool-schemas.test.ts).
import { FIRST_PARTY_TOOL_SEEDS } from '../../../../packages/api-contract/src/first-party-tools.js';
import { inputProblem } from './arguments.js';

const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'work_item');
const actions = seed?.schema.actions as Record<string, { input_schema: Record<string, unknown> }>;
const ITEM = '01J00000000000000000000000';

describe('work_item input schemas', () => {
  it.each([
    ['create', {}],
    ['show', {}],
    ['fact', { item: ITEM }],
    ['state', { item: ITEM }],
    ['handoff', { item: ITEM }],
    ['update', { item: ITEM, ref: 'x' }],
    ['show', { item: 'not-an-id' }],
    ['create', { title: '' }],
    ['create', { title: 'x'.repeat(201) }],
    ['create', { title: 't', ref: { kind: 'branch', value: 'main' } }],
    ['fact', { item: ITEM, claim: 'c', source: 'runtime' }],
    ['fact', { item: ITEM, claim: 'x'.repeat(301) }],
    ['state', { item: ITEM, to: 'finished' }],
    ['state', { item: ITEM, to: 'open', waiting_on: 'not a handle' }],
    ['state', { item: ITEM, to: 'open', expect_rev: 0 }],
    ['handoff', { item: ITEM, agent: '@a', state: 'done' }],
    ['update', { item: ITEM, pr: { repo: 'github.com/acme/app' } }],
    ['update', { item: ITEM, pr: { number: 7 } }],
    ['update', { item: ITEM, pr: { repo: 'github.com/acme/app', number: 0 } }],
    ['update', { item: ITEM, pr: { repo: 'github.com/acme/app', number: 2147483648 } }],
    ['update', { item: ITEM, pr: { repo: 'github.com/acme/app', number: 1.5 } }],
    ['update', { item: ITEM, pr: { repo: 'github.com/acme/app', number: '7' } }],
    ['update', { item: ITEM, pr: { repo: 'acme/app', number: 7 } }],
    ['update', { item: ITEM, pr: { repo: 'https://github.com/acme/app', number: 7 } }],
    ['update', { item: ITEM, pr: { repo: 'github.com/acme/app', number: 7, extra: 1 } }],
    ['update', { item: ITEM, pr: 'github.com/acme/app#7' }],
    ['create', { title: 't', pr: { repo: 'github.com/acme/app', number: 7 } }],
    ['list', { tainted: false }],
    ['create', { title: 't', tainted: true }],
    ['show', { item: ITEM, taint: ['web'] }],
  ] as const)('%s rejects %j', (action, input) => {
    expect(inputProblem(actions[action]?.input_schema, input)).toBeDefined();
  });

  it('has no input field that could carry a taint, a user or an agent id of the caller', () => {
    const names = Object.values(actions).flatMap((a) =>
      Object.keys(a.input_schema['properties'] as Record<string, unknown>),
    );
    expect(names.filter((n) => /taint|user|task|caller/.test(n))).toEqual([]);
  });

  it('accepts a handle with or without its @, and a null ref on update', () => {
    const ok = (action: string, input: unknown) =>
      inputProblem(actions[action]?.input_schema, input) === undefined;
    expect(ok('handoff', { item: ITEM, agent: 'dev-one' })).toBe(true);
    expect(ok('handoff', { item: ITEM, agent: '@dev-one' })).toBe(true);
    expect(ok('update', { item: ITEM, ref: null })).toBe(true);
  });

  it('accepts a pull request link, mixed case, a port and the largest number, and null to clear it', () => {
    const ok = (input: unknown) =>
      inputProblem(actions['update']?.input_schema, input) === undefined;
    expect(ok({ item: ITEM, pr: { repo: 'github.com/Acme/app', number: 7 } })).toBe(true);
    expect(ok({ item: ITEM, pr: { repo: 'git.example.org:8443/a/b.c', number: 2147483647 } })).toBe(
      true,
    );
    expect(ok({ item: ITEM, pr: null })).toBe(true);
    expect(ok({ item: ITEM, ref: null, pr: null })).toBe(true);
  });
});
