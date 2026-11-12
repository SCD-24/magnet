import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LINT_STEPS, main, selectSteps } from '../scripts/lint.mjs';

describe('lint step selection', () => {
  it('selects every step when --only is absent', () => {
    expect(selectSteps(undefined)).toBe(LINT_STEPS);
  });

  it('keeps run order and filters to the named steps', () => {
    expect(selectSteps(['eslint', 'prettier']).map((s) => s.name)).toEqual(['prettier', 'eslint']);
  });

  it('throws on an unknown step name', () => {
    expect(() => selectSteps(['nope'])).toThrow(/unknown lint step.*nope/);
  });

  it('throws on an empty --only list', () => {
    expect(() => selectSteps([])).toThrow(/at least one step/);
  });

  it('main exits 2 on an unknown step name', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(main(['--only=nope'])).toBe(2);
    spy.mockRestore();
  });
});

describe('cross-service src import rule', () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
  const CROSS = "import { x } from '../../agent-runtime/src/x.js';\nexport const y = x;\n";
  const OWN = "import { x } from '../src/x.js';\nexport const y = x;\n";
  const RULE = 'no-restricted-imports';

  async function ruleIds(filePath: string, code: string): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath });
    return result.messages.map((m) => m.ruleId ?? '');
  }

  /** Time allowed for the one-off ESLint warm-up. */
  const WARMUP_TIMEOUT_MS = 30_000;
  // ESLint's first lintText pays a cold start (config + plugin load) that can
  // exceed vitest's 5s default under the parallel set-check harness; warm it once.
  beforeAll(async () => {
    await ruleIds('services/platform-api/src/warmup.ts', OWN);
  }, WARMUP_TIMEOUT_MS);

  it('flags a shipped file importing another service src', async () => {
    expect(await ruleIds('services/platform-api/src/a.ts', CROSS)).toContain(RULE);
    expect(
      await ruleIds('services/platform-api/src/deep/a.ts', CROSS.replace('../..', '../../..')),
    ).toContain(RULE);
  });

  it.each([
    'a.test.ts',
    'a-harness.ts',
    'a.e2e.ts',
    'a-e2e-kit.ts',
    'test-helpers.ts',
    'test-support.ts',
  ])('flags %s importing another service src', async (name) => {
    expect(await ruleIds(`services/platform-api/src/${name}`, CROSS)).toContain(RULE);
  });

  it('does not flag a service importing its own src', async () => {
    expect(await ruleIds('services/platform-api/src/a.ts', OWN)).not.toContain(RULE);
  });

  it('does not flag integration-tests importing a service src', async () => {
    const TESTS_CROSS = "import { r } from '../../../../services/platform-api/src/routes.js';\n";
    expect(
      await ruleIds('packages/integration-tests/src/platform/a.ts', TESTS_CROSS),
    ).not.toContain(RULE);
  });
});
