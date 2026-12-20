import path from 'node:path';
import { interpolate } from './dev-all-env.mjs';
import { bindMountHostPath, restUnder } from './dev-all-mounts.mjs';
import { resolveTlsDir, secretFilesOf, tlsSpec } from './dev-all-tls.mjs';
import { stampVmGate } from './gen-deploy.mjs';

const INFRA_HOSTS = ['postgres', 'keycloak', 'temporal', 'vault', 'minio', 'spire-server'];
const DEFAULT_PG_PORT = '5432';
const COMPOSE_PG_ADDRESS = /postgres:5432/g;
const COMPOSE_DB_TLS_QUERY =
  /^(postgres:\/\/[^?]*)\?sslmode=[^&]*&sslrootcert=\/var\/run\/magnet\/tls\/[^&]*$/;
const LOCALHOST = 'localhost';
const UNKNOWN_EXIT_CODE = -1;
const UNIX_SOCKET_SCHEME = 'unix://';
const SOCKET_BASENAME = /\.sock$/;
const VOLUME_SPEC_SEPARATOR = ':';
const VITE_PREFIX = 'VITE_';
const COUPLED_KEYS = { SPIRE_AGENT_ADMIN_SOCKET: ['GUARD_URL', 'GUARD_TLS_CA'] };
const VAULT_CA_KEYS = new Set(['VAULT_CACERT', 'NODE_EXTRA_CA_CERTS']);
const COMPOSE_TLS_DIR_DEFAULT = '../../infra/tls/dev';

export function composeVaultCaPath(composeDir, dotenv) {
  const dir = dotenv.MAGNET_TLS_DIR || COMPOSE_TLS_DIR_DEFAULT;
  return path.resolve(composeDir, dir, 'ca.crt');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function localizePath(value, svc, tlsBase) {
  const tls = tlsSpec(svc);
  const tlsRest = tls ? restUnder(value, tls.mountPath) : undefined;
  if (tlsRest !== undefined) return path.join(tlsBase, svc.name, tlsRest);
  for (const file of secretFilesOf(svc)) {
    const rest = restUnder(value, file.mountPath);
    if (rest === undefined) continue;
    return path.join(tlsBase, svc.name, path.basename(file.mountPath), rest);
  }
  return undefined;
}

function localizeHosts(value, hosts) {
  const alternatives = hosts.map(escapeRegExp).join('|');
  const pattern = new RegExp(
    `(?<=\\/\\/|@)(?:${alternatives})(?=[:/]|$)|^(?:${alternatives})(?=:\\d)`,
    'g',
  );
  return value.replace(pattern, LOCALHOST);
}

function inNamedVolume(value, svc) {
  const isUnixUrl = value.startsWith(UNIX_SOCKET_SCHEME);
  if (!isUnixUrl && !SOCKET_BASENAME.test(value)) return false;
  const target = isUnixUrl ? value.slice(UNIX_SOCKET_SCHEME.length) : value;
  return (svc.compose?.volumes ?? []).some((spec) => {
    const [source, mountPath] = spec.split(VOLUME_SPEC_SEPARATOR);
    return !/^[./$]/.test(source) && restUnder(target, mountPath) !== undefined;
  });
}

function localize(value, svc, ctx) {
  const hostPath = localizePath(value, svc, ctx.tlsBase) ?? bindMountHostPath(value, svc, ctx);
  if (hostPath !== undefined) return hostPath;
  const withPg = value.replace(COMPOSE_PG_ADDRESS, `${LOCALHOST}:${ctx.pgPort}`);
  return localizeHosts(withPg.replace(COMPOSE_DB_TLS_QUERY, '$1'), ctx.hosts);
}

function interpolateFor(value, dotenv, name) {
  try {
    return interpolate(value, dotenv);
  } catch (err) {
    throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

function manifestEnv(svc, ctx) {
  const env = {};
  for (const [key, value] of Object.entries(svc.env ?? {})) {
    if (value !== '') env[key] = localize(value, svc, ctx);
  }
  if (svc.ports?.http !== undefined) env.PORT = String(svc.ports.http);
  if (svc.ports?.grpc !== undefined) env.GRPC_PORT = String(svc.ports.grpc);
  return env;
}

function dotenvOverrides(svc, dotenv) {
  const env = {};
  for (const key of Object.keys(svc.env ?? {})) if (dotenv[key]) env[key] = dotenv[key];
  return env;
}

function composeOverrides(svc, dotenv, ctx) {
  const env = {};
  const dropped = [];
  for (const [key, raw] of Object.entries(svc.compose?.env ?? {})) {
    const value = interpolateFor(raw, dotenv, svc.name);
    if (value === '') continue;
    if (VAULT_CA_KEYS.has(key)) {
      env[key] = ctx.vaultCa;
      continue;
    }
    if (inNamedVolume(value, svc)) dropped.push(key);
    else env[key] = localize(value, svc, ctx);
  }
  for (const key of dropped) for (const coupled of COUPLED_KEYS[key] ?? []) delete env[coupled];
  return env;
}

function staticEnv(svc, dotenv) {
  const env = {};
  for (const [key, raw] of Object.entries(svc.build?.args ?? {})) {
    if (!key.startsWith(VITE_PREFIX)) continue;
    const value = interpolateFor(raw, dotenv, svc.name);
    if (value !== '') env[key] = value;
  }
  return env;
}

function commandFor(svc) {
  if (svc.language === 'rust') return { command: 'cargo', args: ['run', '-p', svc.package] };
  return { command: 'pnpm', args: ['--filter', svc.package, 'dev'] };
}

function buildSpec(svc, dotenv, ctx) {
  const env =
    svc.language === 'static'
      ? staticEnv(svc, dotenv)
      : {
          ...manifestEnv(svc, ctx),
          ...composeOverrides(svc, dotenv, ctx),
          ...dotenvOverrides(svc, dotenv),
        };
  return { name: svc.name, ...commandFor(svc), env };
}

function withHostDefaults(dotenv) {
  const driver = dotenv.VM_DRIVER || 'fake';
  if (driver !== 'fake') return dotenv;
  return {
    ...dotenv,
    VM_DRIVER: driver,
    COMPUTER_VMS_AVAILABLE: dotenv.COMPUTER_VMS_AVAILABLE || 'false',
  };
}

export function buildServiceList(manifest, rawDotenv, options) {
  const dotenv = withHostDefaults(rawDotenv);
  const ctx = {
    hosts: [...manifest.services.map((svc) => svc.name), ...INFRA_HOSTS],
    tlsBase: options.tlsDir ?? resolveTlsDir(options.composeDir),
    pgPort: dotenv.POSTGRES_PORT || DEFAULT_PG_PORT,
    composeDir: options.composeDir,
    vaultCa: composeVaultCaPath(options.composeDir, dotenv),
    dotenv,
  };
  return stampVmGate(manifest).map((svc) => buildSpec(svc, dotenv, ctx));
}

export function missingInfra(expected, running, completed = []) {
  const satisfied = new Set([...running, ...completed]);
  return expected.filter((name) => !satisfied.has(name));
}

function toPsEntry(raw) {
  if (typeof raw?.Service !== 'string') return undefined;
  return {
    service: raw.Service,
    state: String(raw.State ?? '').toLowerCase(),
    exitCode: Number.isInteger(raw.ExitCode) ? raw.ExitCode : UNKNOWN_EXIT_CODE,
    health: String(raw.Health ?? '').toLowerCase(),
  };
}

export function parseComposePs(text) {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  let rows;
  try {
    rows = trimmed.startsWith('[')
      ? JSON.parse(trimmed)
      : trimmed
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => JSON.parse(line));
  } catch (err) {
    throw new Error(`Could not parse docker compose ps output: ${err.message}`);
  }
  return rows.map(toPsEntry).filter((entry) => entry !== undefined);
}

export function infraStatus(entries) {
  const names = (keep) => [...new Set(entries.filter(keep).map((entry) => entry.service))];
  return {
    running: names((entry) => entry.state === 'running'),
    completed: names((entry) => entry.state === 'exited' && entry.exitCode === 0),
  };
}

export function infraReadiness(services, entries, oneShots) {
  const failed = [];
  const pending = [];
  for (const name of services) {
    const own = entries.filter((entry) => entry.service === name);
    const oneShot = oneShots.has(name);
    const problem = own.map((entry) => containerProblem(entry, oneShot)).find(Boolean);
    if (problem !== undefined) failed.push(`${name}: ${problem}`);
    else if (own.length === 0 || !own.every((entry) => containerReady(entry, oneShot))) {
      pending.push(name);
    }
  }
  return { failed, pending };
}

export function oneShotServices(compose) {
  const entries = Object.entries(compose.services ?? {});
  return new Set(entries.filter(([, svc]) => svc.restart === 'no').map(([name]) => name));
}

function containerProblem(entry, oneShot) {
  if (entry.state === 'exited' && (entry.exitCode !== 0 || !oneShot)) {
    return `exited (${entry.exitCode})`;
  }
  if (entry.state === 'dead') return 'dead';
  if (entry.state === 'running' && entry.health === 'unhealthy') return 'unhealthy';
  return undefined;
}

function containerReady(entry, oneShot) {
  if (entry.state === 'exited') return oneShot && entry.exitCode === 0;
  return entry.state === 'running' && (entry.health === '' || entry.health === 'healthy');
}

export function infraServices(composeServices, manifest) {
  const skip = new Set((manifest.services ?? []).map((svc) => svc.name));
  skip.add('migrate');
  skip.add('tls-init');
  return composeServices.filter((name) => !skip.has(name));
}

export function composeUpArgs(services) {
  return ['compose', 'up', '-d', '--build', ...services];
}

export function parseServiceLines(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

export function createLinePrefixer(label, write) {
  let buffer = '';
  return {
    push(chunk) {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) write(`${label} ${line.replace(/\r$/, '')}`);
    },
    flush() {
      if (buffer === '') return;
      write(`${label} ${buffer.replace(/\r$/, '')}`);
      buffer = '';
    },
  };
}
