import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseCargoGraph, readPnpmGraph } from './affected-graph.mjs';
import { isEntry } from './is-entry.mjs';
import { preferRustup } from './rustup-path.mjs';

export { parseCargoGraph, parseWorkspaceGlobs, readPnpmGraph } from './affected-graph.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KIB = 1024;
const MAX_BUFFER_MIB = 256;
const MAX_BUFFER = MAX_BUFFER_MIB * KIB * KIB;
const FIRST_ARG_INDEX = 2;
const SHORT_SHA_LENGTH = 7;
const EXIT_TRUE = 0;
const EXIT_FALSE = 1;
const PROTO_DIR = 'proto/';
const PROTO_CARGO_CRATE = 'guard-proto';
const PROTO_PNPM_PACKAGE = '@magnet/guard-proto';
const INFRA_PNPM_PACKAGE = '@magnet/infra';
const NOTICES_FILE = 'THIRD_PARTY.md';
const NOTICES_PNPM_PACKAGES = [INFRA_PNPM_PACKAGE, '@magnet/web-app'];
const INFRA_PREFIXES = ['deploy/', '.github/workflows/'];
const INFRA_FILES = ['docker-compose.yml', '.env.example'];

export const TRIGGER_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'vitest.shared.ts',
  'tsconfig.base.json',
  'Cargo.toml',
  'Cargo.lock',
  'rust-toolchain.toml',
  '.github/workflows/ci.yml',
  '.forestree/checks.json',
];
export const TRIGGER_PREFIXES = ['scripts/', 'db/', '.github/actions/'];
const LINT_CONFIG_PATTERN =
  /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\..*)?|\.prettierrc(\..*)?|prettier\.config\.[cm]?[jt]s|\.prettierignore|\.eslintignore)$/;
export const IGNORABLE_PREFIXES = ['docs/', '.forestree/', '.github/', PROTO_DIR];
export const IGNORABLE_FILES = [];
const MARKDOWN_SUFFIX = '.md';
export const INTEGRATION_PATTERN =
  /^(db\/|packages\/|services\/|crates\/|proto\/|infra\/postgres\/|infra\/minio\/|scripts\/|\.github\/workflows\/ci\.yml$|\.github\/actions\/|(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|vitest\.shared\.ts|tsconfig\.base\.json|Cargo\.toml|Cargo\.lock|rust-toolchain\.toml)$)/;
export const DEPLOY_PREFIX = 'deploy/';
export const DEPLOY_FILES = ['docker-compose.yml', 'scripts/gen-deploy.mjs'];

export function isTrigger(file) {
  return (
    TRIGGER_FILES.includes(file) ||
    TRIGGER_PREFIXES.some((p) => file.startsWith(p)) ||
    LINT_CONFIG_PATTERN.test(file)
  );
}

export function isIgnorable(file) {
  return (
    file.endsWith(MARKDOWN_SUFFIX) ||
    IGNORABLE_FILES.includes(file) ||
    IGNORABLE_PREFIXES.some((p) => file.startsWith(p))
  );
}

export function ownerOf(packages, file) {
  let best;
  for (const pkg of packages) {
    const inside = pkg.dir === '' || file.startsWith(`${pkg.dir}/`);
    if (inside && (!best || pkg.dir.length > best.dir.length)) best = pkg;
  }
  return best?.name;
}

export function reverseClosure(packages, seeds) {
  const out = new Set(seeds);
  const queue = [...out];
  while (queue.length > 0) {
    const current = queue.pop();
    for (const pkg of packages) {
      if (pkg.deps.includes(current) && !out.has(pkg.name)) {
        out.add(pkg.name);
        queue.push(pkg.name);
      }
    }
  }
  return [...out].sort();
}

function allNames(packages) {
  return [...new Set(packages.map((p) => p.name))].sort();
}

export function fullResult({ pnpmGraph, cargoGraph }, reason) {
  return {
    full: true,
    pnpm: allNames(pnpmGraph),
    cargo: allNames(cargoGraph),
    integration: true,
    deploy: true,
    reason,
  };
}

export function isInfraSeed(file) {
  return INFRA_FILES.includes(file) || INFRA_PREFIXES.some((p) => file.startsWith(p));
}

function seedSpecial(file, pnpm, cargo) {
  if (file.startsWith(PROTO_DIR)) {
    pnpm.add(PROTO_PNPM_PACKAGE);
    cargo.add(PROTO_CARGO_CRATE);
    return true;
  }
  if (file === NOTICES_FILE) {
    for (const name of NOTICES_PNPM_PACKAGES) pnpm.add(name);
    return true;
  }
  if (isInfraSeed(file)) {
    pnpm.add(INFRA_PNPM_PACKAGE);
    return true;
  }
  return false;
}

function collectSeeds({ changed, pnpmGraph, cargoGraph }) {
  const pnpm = new Set();
  const cargo = new Set();
  for (const file of changed) {
    if (isTrigger(file)) return { pnpm, cargo, fullReason: `trigger path changed: ${file}` };
    const seeded = seedSpecial(file, pnpm, cargo);
    const pnpmOwner = ownerOf(pnpmGraph, file);
    const cargoOwner = ownerOf(cargoGraph, file);
    if (pnpmOwner) pnpm.add(pnpmOwner);
    if (cargoOwner) cargo.add(cargoOwner);
    if (!seeded && !pnpmOwner && !cargoOwner && !isIgnorable(file)) {
      return { pnpm, cargo, fullReason: `unknown path changed: ${file}` };
    }
  }
  return { pnpm, cargo };
}

export function computeAffected(input) {
  const seeds = collectSeeds(input);
  if (seeds.fullReason) return fullResult(input, seeds.fullReason);
  const { changed } = input;
  return {
    full: false,
    pnpm: reverseClosure(input.pnpmGraph, seeds.pnpm),
    cargo: reverseClosure(input.cargoGraph, seeds.cargo),
    integration: changed.some((f) => INTEGRATION_PATTERN.test(f)),
    deploy: changed.some((f) => f.startsWith(DEPLOY_PREFIX) || DEPLOY_FILES.includes(f)),
    reason: input.reason ?? `${changed.length} files changed`,
  };
}

function mustRun(run, cmd, args) {
  const result = run(cmd, args);
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed with status ${String(result.status)}`);
  }
  return result.stdout.trim();
}

export function parseArgs(argv, env) {
  const valueOf = (flag) => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  let mode = 'json';
  if (argv.includes('--pnpm-flags')) mode = 'pnpm';
  if (argv.includes('--cargo-flags')) mode = 'cargo';
  if (argv.includes('--is')) mode = 'is';
  return {
    full: argv.includes('--full') || env.AFFECTED_FULL === '1',
    base: valueOf('--base') ?? (env.BASE || undefined),
    mode,
    is: valueOf('--is'),
  };
}

function changedFiles(run, base) {
  const diff = mustRun(run, 'git', ['diff', '--name-only', base]);
  const untracked = mustRun(run, 'git', ['ls-files', '--others', '--exclude-standard']);
  const lines = `${diff}\n${untracked}`.split('\n').map((l) => l.trim());
  return [...new Set(lines.filter(Boolean))];
}

export function resolveAffected({ run, readFile, listDirs, env, argv }) {
  const graphs = { pnpmGraph: [], cargoGraph: [] };
  try {
    const options = parseArgs(argv, env);
    graphs.pnpmGraph = readPnpmGraph({ readFile, listDirs });
    const metadata = mustRun(run, 'cargo', ['metadata', '--no-deps', '--format-version', '1']);
    graphs.cargoGraph = parseCargoGraph(metadata);
    if (options.full) return fullResult(graphs, 'full run requested (--full or AFFECTED_FULL=1)');
    const base = options.base ?? mustRun(run, 'git', ['merge-base', 'origin/main', 'HEAD']);
    const baseSha = mustRun(run, 'git', ['rev-parse', '--verify', `${base}^{commit}`]);
    const headSha = mustRun(run, 'git', ['rev-parse', 'HEAD']);
    const changed = changedFiles(run, base);
    if (changed.length === 0 && baseSha === headSha) {
      return fullResult(graphs, `base ${baseSha.slice(0, SHORT_SHA_LENGTH)} is HEAD: full run`);
    }
    const reason = `${changed.length} files changed since ${baseSha.slice(0, SHORT_SHA_LENGTH)}`;
    return computeAffected({ changed, ...graphs, reason });
  } catch (error) {
    return fullResult(
      graphs,
      `failure, full run: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function formatPnpmFlags(affected) {
  if (affected.full) return '-r';
  return affected.pnpm.map((name) => `--filter ${name}`).join(' ');
}

export function formatCargoFlags(affected) {
  if (affected.full) return '--workspace';
  return affected.cargo.map((name) => `-p ${name}`).join(' ');
}

function realRun(cmd, args) {
  const result = spawnSync(cmd, args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '' };
}

export function resolveAffectedHere(argv = [], env = process.env) {
  return resolveAffected({
    run: realRun,
    readFile: (file) => readFileSync(path.join(root, file), 'utf8'),
    listDirs: (dir) =>
      readdirSync(path.join(root, dir), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name),
    env,
    argv,
  });
}

function main() {
  preferRustup();
  const argv = process.argv.slice(FIRST_ARG_INDEX);
  const affected = resolveAffectedHere(argv);
  const { mode, is } = parseArgs(argv, process.env);
  if (mode === 'is') {
    process.exitCode = affected[is] === true ? EXIT_TRUE : EXIT_FALSE;
    return;
  }
  const views = { pnpm: formatPnpmFlags, cargo: formatCargoFlags, json: JSON.stringify };
  console.log(views[mode](affected));
}

if (isEntry(process.argv[1], import.meta.url)) main();
