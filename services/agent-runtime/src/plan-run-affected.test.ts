import { PLAN_COMMAND_MAX } from '@magnet/api-contract/plan';
import { describe, expect, it } from 'vitest';
import { affectedCommand, changedFilesOf, selectForWave, underPaths } from './plan-run-affected.js';
import type { ApprovedCheck } from './plan-run-store.js';

const BASE = 'a'.repeat(40);
const BASE_64 = 'b'.repeat(64);

const check = (id: string, extra: Partial<ApprovedCheck> = {}, tier = 'fast'): ApprovedCheck => ({
  ...{
    id,
    tier: tier as ApprovedCheck['tier'],
    command: `pnpm ${id}`,
    scriptSha256: 'e'.repeat(64),
  },
  ...{ approvalHash: 'a'.repeat(64), reportPath: null, timeoutS: 600 },
  ...extra,
});
const files = (...list: string[]) => ({ files: list, complete: true });

describe('changedFilesOf', () => {
  const answer = (data: unknown) => JSON.stringify({ data });

  it('lists the paths of a complete answer', () => {
    const changed = [
      { path: 'a/b.ts', status: 'M' },
      { path: 'c.md', status: 'A' },
    ];
    expect(changedFilesOf(answer({ changed, truncated: false }))).toEqual(files('a/b.ts', 'c.md'));
  });

  it.each([
    ['unparseable', 'not json'],
    ['truncated', answer({ changed: [{ path: 'a' }], truncated: true })],
    ['without the truncated flag', answer({ changed: [{ path: 'a' }] })],
    ['of another shape', answer({ changed: 'a' })],
    ['with a record without a path', answer({ changed: [{ path: 'a' }, {}], truncated: false })],
    ['empty', ''],
  ])('is not complete when %s', (_name, text) => {
    expect(changedFilesOf(text).complete).toBe(false);
  });
});

describe('underPaths', () => {
  it('matches an equal path', () => expect(underPaths('src/a.ts', ['src/a.ts'])).toBe(true));
  it('matches a folder prefix ending in a slash', () =>
    expect(underPaths('src/x/a.ts', ['docs/', 'src/'])).toBe(true));
  it('does not match another path', () => expect(underPaths('lib/a.ts', ['src/'])).toBe(false));
  it('does not match a sibling folder with the same prefix text', () => {
    expect(underPaths('src-extra/a.ts', ['src/'])).toBe(false);
    expect(underPaths('src-extra/a.ts', ['src'])).toBe(false);
    expect(underPaths('srcs.ts', ['src'])).toBe(false);
  });
});

describe('selectForWave', () => {
  const ui = check('ui', { paths: ['web/'] });
  const api = check('api', { paths: ['api/'] });
  const all = check('all');

  it('skips a check whose paths hold no changed file; one without paths always runs', () => {
    const out = selectForWave([ui, api, all], files('api/x.ts'));
    expect(out.run.map((c) => c.id)).toEqual(['api', 'all']);
    expect(out.skipped.map((c) => c.id)).toEqual(['ui']);
  });

  it('skips nothing when the changed list is not complete', () => {
    const out = selectForWave([ui, api, all], { files: ['api/x.ts'], complete: false });
    expect(out.run).toHaveLength(3);
    expect(out.skipped).toEqual([]);
  });

  it('skips nothing when that would leave no check to run', () => {
    const out = selectForWave([ui, api], files('docs/x.md'));
    expect(out.run).toEqual([ui, api]);
    expect(out.skipped).toEqual([]);
  });

  it('never skips the setup check', () => {
    const setup = check('setup', { paths: ['web/'] }, 'setup');
    const out = selectForWave([setup, all], files('docs/x.md'));
    expect(out.skipped).toEqual([]);
  });
});

describe('affectedCommand', () => {
  const affected = (affectedCommand: string) => check('unit', { affectedCommand });

  it('replaces every {base} with the base commit', () => {
    expect(affectedCommand(affected('t --from {base} --to {base}'), BASE)).toBe(
      `t --from ${BASE} --to ${BASE}`,
    );
  });

  it('accepts a 64-character base', () => {
    expect(affectedCommand(affected('t {base}'), BASE_64)).toBe(`t ${BASE_64}`);
  });

  it('is null for a check without an affected command, whatever the base', () => {
    expect(affectedCommand(check('unit'), null)).toBeNull();
    expect(affectedCommand(check('unit'), 'main')).toBeNull();
  });

  it.each([
    ['missing', null],
    ['a branch name', 'main'],
    ['short', 'a'.repeat(39)],
    ['between the two lengths', 'a'.repeat(50)],
    ['upper case', 'A'.repeat(40)],
    ['with a suffix', `${BASE}\n`],
  ])('throws plan_base_invalid for a base that is %s', (_name, base) => {
    expect(() => affectedCommand(affected('t {base}'), base)).toThrow(
      expect.objectContaining({ code: 'plan_base_invalid' }),
    );
  });

  it('is null when the result is over the command limit', () => {
    const fits = 't {base} '.padEnd(PLAN_COMMAND_MAX - 34, 'x');
    expect(affectedCommand(affected(fits), BASE)).toHaveLength(PLAN_COMMAND_MAX);
    expect(affectedCommand(affected(`${fits}x`), BASE)).toBeNull();
  });
});
