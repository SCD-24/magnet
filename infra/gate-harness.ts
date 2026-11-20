import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runGate,
  type GateAffected,
  type GateResult,
  type RunnerResult,
} from '../scripts/gate.mjs';

export const SHA = 'a'.repeat(40);
export const OTHER = 'b'.repeat(40);
export const BASE = 'c'.repeat(40);
export const GOOD_ENV = {
  DATABASE_URL: 'postgres://x',
  SHARED_FILES_S3_ENDPOINT: 'http://minio',
  SHARED_FILES_S3_ACCESS_KEY: 'k',
  SHARED_FILES_S3_SECRET_KEY: 's',
  MINIO_ROOT_USER: 'x',
  MINIO_ROOT_PASSWORD: 'x',
  MINIO_PLATFORM_API_PASSWORD: 'x',
  MINIO_AGENT_WORKER_PASSWORD: 'x',
  MINIO_COMPUTER_RUNTIME_PASSWORD: 'x',
  MINIO_MEMORY_ENGINE_PASSWORD: 'x',
  MINIO_MC_IMAGE: 'x',
  POLICY_GUARD_DB_PASSWORD: 'x',
  TEMPORAL_TEST_SERVER: '1',
};
/** [step name, the command it runs]. */
export const COMMAND_STEPS: [string, string][] = [
  ['install', 'pnpm install --frozen-lockfile'],
  ['lint:prettier', 'prettier --check --cache --cache-strategy content .'],
  [
    'lint:eslint',
    'eslint --cache --cache-strategy content --cache-location node_modules/.cache/eslint/ packages services infra',
  ],
  ['lint:web-app', 'pnpm --filter @magnet/web-app lint'],
  ['lint:buf', 'pnpm --filter @magnet/guard-proto lint:buf'],
  ['lint:rustfmt', 'cargo fmt --all --check'],
  ['lint:clippy', 'cargo clippy --workspace --all-targets -- -D warnings'],
  ['typecheck', 'pnpm typecheck'],
  ['db:migrate', 'pnpm db:migrate'],
  ['test', 'pnpm test'],
  ['test:integration', 'pnpm test:integration'],
  ['deploy:check', 'pnpm deploy:check'],
];
export const STEP_NAMES = [
  'preflight',
  'install',
  'lint:prettier',
  'lint:eslint',
  'lint:web-app',
  'lint:buf',
  'lint:rustfmt',
  'lint:clippy',
  'typecheck',
  'db:migrate',
  'test',
  'test:integration',
  'zero-skipped',
  'deploy:check',
];
export const cargoLine = (passed: number, ignored = 0, failed = 0): string =>
  `test result: ok. ${String(passed)} passed; ${String(failed)} failed; ${String(ignored)} ignored; 0 measured; 0 filtered out; finished in 0.1s\n`;

/** What the stubbed resolver answers for `--full`, and for a branch unless the setup says otherwise. */
export const FULL: GateAffected = {
  full: true,
  pnpm: ['@magnet/a'],
  cargo: ['crate-a'],
  integration: true,
  deploy: true,
  reason: 'full run requested',
};

export interface Setup {
  /** Affected set the resolver answers for a branch (`--base <sha>`). */
  affected?: GateAffected;
  /** Branch git reports (default `feature`). */
  branch?: string;
  statusOut?: string;
  changed?: string[];
  failOn?: string;
  failCode?: number;
  noTools?: string[];
  unit?: string[];
  integration?: string[];
  unitCargo?: string;
  integrationCargo?: string;
  heads?: string[];
  body?: string;
}

export interface Harness {
  calls: string[];
  /** Env each step command was run with, keyed by the command line. */
  envs: Record<string, Record<string, string> | undefined>;
  edits: string[];
  /** Arguments each affected-set resolution was asked with. */
  affectedArgs: string[][];
  affected: (argv: string[]) => GateAffected;
  root: string;
  runner: (cmd: string, args: string[], opts?: { env?: Record<string, string> }) => RunnerResult;
}

const ok = (stdout = ''): RunnerResult => ({ status: 0, stdout, stderr: '' });

const writeReport = (dir: string | undefined, statuses: string[]): void => {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const assertionResults = statuses.map((status, i) => ({ status, fullName: `t${String(i)}` }));
  writeFileSync(join(dir, 'pkg.json'), JSON.stringify({ testResults: [{ assertionResults }] }));
};

export const harness = (setup: Setup = {}): Harness => {
  const calls: string[] = [];
  const edits: string[] = [];
  const envs: Harness['envs'] = {};
  const heads = [...(setup.heads ?? [SHA])];
  const root = mkdtempSync(join(tmpdir(), 'gate-'));
  const git = (args: string[]): RunnerResult => {
    const key = args.join(' ');
    if (key === 'rev-parse HEAD') return ok(`${SHA}\n`);
    if (key.startsWith('rev-parse --abbrev-ref')) return ok(`${setup.branch ?? 'feature'}\n`);
    if (key.startsWith('merge-base')) return ok(`${BASE}\n`);
    if (key.startsWith('diff --name-only')) return ok((setup.changed ?? ['README.md']).join('\n'));
    if (key === 'status --porcelain') return ok(setup.statusOut ?? '');
    return { status: 1, stdout: '', stderr: 'unexpected git' };
  };
  const gh = (args: string[]): RunnerResult => {
    if (args[1] === 'view') {
      const head = heads.length > 1 ? (heads.shift() as string) : (heads[0] as string);
      return ok(JSON.stringify({ headRefOid: head, body: setup.body ?? 'Intro text\n' }));
    }
    edits.push(readFileSync(args[args.indexOf('--body-file') + 1] as string, 'utf8'));
    return ok();
  };
  const runner: Harness['runner'] = (cmd, args, opts) => {
    const key = [cmd, ...args].join(' ');
    calls.push(key);
    envs[key] = opts?.env;
    if (cmd === 'git') return git(args);
    if (cmd === 'gh') return gh(args);
    if (args[0] === '--version') {
      if (setup.noTools?.includes(cmd)) return { status: null, stdout: '', stderr: 'ENOENT' };
      return ok(`${cmd} 1.0.0\n`);
    }
    if (key === 'pnpm test' || key === 'pnpm test --affected') {
      writeReport(opts?.env?.VITEST_REPORT_DIR, setup.unit ?? ['passed', 'passed']);
      if (setup.failOn !== key) return ok(setup.unitCargo ?? cargoLine(3));
    }
    if (key === 'pnpm test:integration') {
      writeReport(opts?.env?.INTEGRATION_REPORT_DIR, setup.integration ?? ['passed']);
      if (setup.failOn !== key) return ok(setup.integrationCargo ?? cargoLine(2));
    }
    if (setup.failOn === key) return { status: setup.failCode ?? 3, stdout: '', stderr: '' };
    return ok();
  };
  const affectedArgs: string[][] = [];
  const affected = (argv: string[]): GateAffected => {
    affectedArgs.push(argv);
    return argv.includes('--full') ? FULL : (setup.affected ?? FULL);
  };
  return { calls, envs, edits, affectedArgs, affected, root, runner };
};

export const run = (h: Harness, argv: string[] = [], env: Record<string, string> = GOOD_ENV) => {
  const errors: string[] = [];
  const logs: string[] = [];
  const done = runGate({
    argv,
    env,
    runner: h.runner,
    affected: h.affected,
    root: h.root,
    now: () => new Date('2026-01-02T03:04:05.000Z'),
    nodeVersion: 'v22.0.0',
    log: (m) => logs.push(m),
    err: (m) => errors.push(m),
  });
  return done.then((outcome) => ({ ...outcome, errors, logs }));
};

export const stepCalls = (h: Harness): string[] =>
  h.calls.filter((c) => !c.startsWith('git ') && !c.startsWith('gh ') && !c.includes('--version'));

export const statuses = (result: GateResult | undefined): string[] =>
  (result?.steps ?? []).map((s) => `${s.name}:${s.status}`);
