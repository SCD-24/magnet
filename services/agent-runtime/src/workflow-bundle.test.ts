import { execFile, execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { withoutDevelopmentCondition, workflowBundlerOptions } from './workflow-bundle.js';

const run = promisify(execFile);
const pkgDir = fileURLToPath(new URL('..', import.meta.url));
// Webpack resolves @magnet/runtime-contracts through this package's node_modules, which may
// point outside the checkout (a shared install): build the copy it actually resolves to.
const contractsDir = realpathSync(`${pkgDir}node_modules/@magnet/runtime-contracts`);
const tsc = fileURLToPath(new URL('../../../node_modules/typescript/bin/tsc', import.meta.url));

/** The production bundling path, run by plain `node` exactly as `node dist/main.js` would. */
const BUNDLE_SCRIPT = `
import { bundleWorkflowCode } from '@temporalio/worker';
import { workflowBundlerOptions, workflowsPath } from './dist/workflow-bundle.js';
const entry = workflowsPath();
if (!entry.endsWith('dist/workflows/task-workflow.js')) throw new Error('entry ' + entry);
const { code } = await bundleWorkflowCode({ workflowsPath: entry, ...workflowBundlerOptions(entry) });
process.stdout.write(JSON.stringify({ bytes: code.length, fromSrc: /runtime-contracts\\/src\\//.test(code) }));
`;

function build(project: string): void {
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd: project,
    stdio: 'pipe',
  });
}

describe('workflow bundle (#234)', () => {
  beforeAll(() => {
    build(contractsDir);
    build(pkgDir);
    expect(existsSync(`${pkgDir}/dist/workflows/task-workflow.js`)).toBe(true);
  }, 50_000);

  it('bundles the compiled workflows without the development export condition', async () => {
    const env = { ...process.env };
    delete env['NODE_OPTIONS'];
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', BUNDLE_SCRIPT], {
      cwd: pkgDir,
      env,
      timeout: 55_000,
    });
    const result = JSON.parse(stdout) as { bytes: number; fromSrc: boolean };
    expect(result.bytes).toBeGreaterThan(1000);
    expect(result.fromSrc).toBe(false);
  }, 60_000);

  it('only drops the development condition for compiled .js entries', () => {
    expect(workflowBundlerOptions('/x/task-workflow.ts')).toEqual({});
    const hook = workflowBundlerOptions('/x/task-workflow.js').webpackConfigHook;
    const out = hook?.({ resolve: { conditionNames: ['webpack', 'development', 'browser'] } });
    expect(out?.resolve?.conditionNames).toEqual(['production', 'webpack', 'browser']);
    expect(withoutDevelopmentCondition({}).resolve?.conditionNames).not.toContain('development');
  });
});
