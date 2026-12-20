import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const FIRST_USER_ARG = 2;
const WORKDIR = '/work/apps/web-app';
const IMAGE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const VISUAL_PROJECTS = [
  'visual-desktop-light',
  'visual-desktop-dark',
  'visual-mobile-light',
  'visual-mobile-dark',
];

export function playwrightImage(version) {
  return `mcr.microsoft.com/playwright:v${version}-noble`;
}

function stripProjects(args) {
  const kept = [];
  let inValues = false;
  for (const arg of args) {
    const isFlag = arg === '--project' || arg === '-p';
    if (isFlag || arg.startsWith('--project=') || arg.startsWith('-p=')) {
      inValues = isFlag;
    } else if (!inValues || arg.startsWith('-')) {
      inValues = false;
      kept.push(arg);
    }
  }
  return { kept, removed: kept.length < args.length };
}

function containerEnv() {
  return [
    `PATH=${WORKDIR}/node_modules/.bin:${IMAGE_PATH}`,
    'HOME=/tmp/home',
    'E2E_REUSE_SERVER=0',
    `E2E_OUTPUT_DIR=${WORKDIR}/test-results/visual-docker`,
    `E2E_VITE_CACHE_DIR=${WORKDIR}/node_modules/.vite-e2e/visual-docker`,
  ].flatMap((pair) => ['-e', pair]);
}

export function dockerPlan({ version, repoRoot, uid, gid, runtime = 'docker', args = [] }) {
  const user = runtime === 'podman' ? ['--userns=keep-id'] : ['--user', `${uid}:${gid}`];
  return [
    'run',
    '--rm',
    '--ipc=host',
    '--security-opt',
    'label=disable',
    ...user,
    ...containerEnv(),
    ...['-v', `${repoRoot}:/work`, '-w', WORKDIR, playwrightImage(version)],
    ...['node_modules/.bin/playwright', 'test', '-c', 'e2e/playwright.config.ts'],
    ...VISUAL_PROJECTS.map((p) => `--project=${p}`),
    ...stripProjects(args).kept,
  ];
}

function installedVersion(appDir) {
  const require = createRequire(resolve(appDir, 'package.json'));
  return require('@playwright/test/package.json').version;
}

function runContainer(runtime, argv) {
  return new Promise((done) => {
    const child = spawn(runtime, argv, { stdio: 'inherit' });
    child.on('error', (err) => {
      const missing = err.code === 'ENOENT';
      const reason = missing ? `"${runtime}" was not found on PATH` : err.message;
      console.error(`test:e2e:visual:docker: cannot start ${runtime}: ${reason}`);
      done(1);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}

export async function main({ env = process.env, argv = process.argv } = {}) {
  const appDir = resolve(dirname(resolve(argv[1])), '..');
  const runtime = env.E2E_CONTAINER_RUNTIME === 'podman' ? 'podman' : 'docker';
  const args = argv.slice(FIRST_USER_ARG).filter((arg) => arg !== '--');
  if (stripProjects(args).removed) {
    console.warn('E2E: --project is owned by the visual runner (visual-*); ignoring it');
  }
  const runArgv = dockerPlan({
    version: installedVersion(appDir),
    repoRoot: resolve(appDir, '..', '..'),
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    runtime,
    args,
  });
  return runContainer(runtime, runArgv);
}

if (process.argv[1]?.endsWith('run-visual-docker.js')) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
