/**
 * Pure helpers for the all-services dev runner: turns deploy/services.yaml plus .env into
 * host-run process specs (localhost endpoints, host TLS paths). Performs no I/O.
 */
import path from 'node:path';
import { interpolate } from './dev-all-env.mjs';
import { resolveTlsDir } from './dev-all-tls.mjs';

const INFRA_HOSTS = ['postgres', 'keycloak', 'temporal', 'vault', 'minio', 'spire-server'];
const DEFAULT_PG_PORT = '5432';
const COMPOSE_PG_ADDRESS = /postgres:5432/g;
const LOCALHOST = 'localhost';

/**
 * Escape a string for use inside a RegExp.
 * @param {string} text - raw text.
 * @returns {string} escaped text.
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Remainder of `value` below `mountPath`, or undefined when it is not at or under it.
 * @param {string} value - candidate path.
 * @param {string} mountPath - container mount path.
 * @returns {string | undefined} the relative rest ('' when equal).
 */
function restUnder(value, mountPath) {
  if (value === mountPath) return '';
  const prefix = mountPath.endsWith('/') ? mountPath : `${mountPath}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

/**
 * Map a container mTLS/secret-file path to its host path, or undefined when unrelated.
 * @param {string} value - env value.
 * @param {any} svc - manifest service.
 * @param {string} tlsBase - host TLS directory.
 * @returns {string | undefined} host path.
 */
function localizePath(value, svc, tlsBase) {
  const tlsRest = svc.mtls ? restUnder(value, svc.mtls.mountPath) : undefined;
  if (tlsRest !== undefined) return path.join(tlsBase, svc.name, tlsRest);
  for (const file of svc.secretFiles ?? []) {
    const rest = restUnder(value, file.mountPath);
    if (rest === undefined) continue;
    return path.join(tlsBase, svc.name, path.basename(file.mountPath), rest);
  }
  return undefined;
}

/**
 * Replace container hostnames with localhost (after `//`, `@`, or a leading `host:port`).
 * @param {string} value - env value.
 * @param {string[]} hosts - container hostnames.
 * @returns {string} localized value.
 */
function localizeHosts(value, hosts) {
  const alternatives = hosts.map(escapeRegExp).join('|');
  const pattern = new RegExp(
    `(?<=\\/\\/|@)(?:${alternatives})(?=[:/]|$)|^(?:${alternatives})(?=:\\d)`,
    'g',
  );
  return value.replace(pattern, LOCALHOST);
}

/**
 * Rewrite a container-network value for a process running on the host.
 * @param {string} value - env value.
 * @param {any} svc - manifest service.
 * @param {{ hosts: string[], tlsBase: string, pgPort: string }} ctx - localization context.
 * @returns {string} localized value.
 */
function localize(value, svc, ctx) {
  const hostPath = localizePath(value, svc, ctx.tlsBase);
  if (hostPath !== undefined) return hostPath;
  const withPg = value.replace(COMPOSE_PG_ADDRESS, `${LOCALHOST}:${ctx.pgPort}`);
  return localizeHosts(withPg, ctx.hosts);
}

/**
 * Interpolate a compose value against .env, naming the service on failure.
 * @param {string} value - raw value.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @param {string} name - service name.
 * @returns {string} interpolated value.
 */
function interpolateFor(value, dotenv, name) {
  try {
    return interpolate(value, dotenv);
  } catch (err) {
    throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

/**
 * Manifest env (non-empty, localized), ports, then same-name .env overrides (verbatim).
 * @param {any} svc - manifest service.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @param {any} ctx - localization context.
 * @returns {Record<string, string>} env.
 */
function manifestEnv(svc, dotenv, ctx) {
  const entries = Object.entries(svc.env ?? {});
  const env = {};
  for (const [key, value] of entries) if (value !== '') env[key] = localize(value, svc, ctx);
  if (svc.ports?.http !== undefined) env.PORT = String(svc.ports.http);
  if (svc.ports?.grpc !== undefined) env.GRPC_PORT = String(svc.ports.grpc);
  for (const [key] of entries) if (dotenv[key]) env[key] = dotenv[key];
  return env;
}

/**
 * Compose-only env entries: interpolated against .env, localized, empties dropped.
 * @param {any} svc - manifest service.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @param {any} ctx - localization context.
 * @returns {Record<string, string>} env.
 */
function composeOverrides(svc, dotenv, ctx) {
  const env = {};
  for (const [key, raw] of Object.entries(svc.compose?.env ?? {})) {
    const value = interpolateFor(raw, dotenv, svc.name);
    if (value !== '') env[key] = localize(value, svc, ctx);
  }
  return env;
}

/**
 * Env for a static service: its build args (VITE_*), interpolated, empties dropped.
 * @param {any} svc - manifest service.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @returns {Record<string, string>} env.
 */
function staticEnv(svc, dotenv) {
  const env = {};
  for (const [key, raw] of Object.entries(svc.build?.args ?? {})) {
    const value = interpolateFor(raw, dotenv, svc.name);
    if (value !== '') env[key] = value;
  }
  return env;
}

/**
 * Command and arguments for a service language.
 * @param {any} svc - manifest service.
 * @returns {{ command: string, args: string[] }} the command.
 */
function commandFor(svc) {
  if (svc.language === 'rust') return { command: 'cargo', args: ['run', '-p', svc.package] };
  return { command: 'pnpm', args: ['--filter', svc.package, 'dev'] };
}

/**
 * Build one process spec.
 * @param {any} svc - manifest service.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @param {any} ctx - localization context.
 * @returns {{ name: string, command: string, args: string[], env: Record<string, string> }} spec.
 */
function buildSpec(svc, dotenv, ctx) {
  const env =
    svc.language === 'static'
      ? staticEnv(svc, dotenv)
      : { ...manifestEnv(svc, dotenv, ctx), ...composeOverrides(svc, dotenv, ctx) };
  return { name: svc.name, ...commandFor(svc), env };
}

/**
 * One host-run process spec per manifest service, in manifest order.
 * @param {{ services: any[] }} manifest - parsed deploy/services.yaml.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @param {{ composeDir: string, tlsDir?: string }} options - absolute deploy/compose path and an
 *   optional TLS directory override.
 * @returns {{ name: string, command: string, args: string[], env: Record<string, string> }[]} specs.
 */
export function buildServiceList(manifest, dotenv, options) {
  const ctx = {
    hosts: [...manifest.services.map((svc) => svc.name), ...INFRA_HOSTS],
    tlsBase: options.tlsDir ?? resolveTlsDir(options.composeDir),
    pgPort: dotenv.POSTGRES_PORT || DEFAULT_PG_PORT,
  };
  return manifest.services.map((svc) => buildSpec(svc, dotenv, ctx));
}

/**
 * Expected infra services that are not running, order preserved.
 * @param {string[]} expected - expected service names.
 * @param {string[]} running - running service names.
 * @returns {string[]} missing names.
 */
export function missingInfra(expected, running) {
  const up = new Set(running);
  return expected.filter((name) => !up.has(name));
}

/**
 * Compose services that are pure infrastructure: not manifest app services, not `migrate`.
 * @param {string[]} composeServices - names from `docker compose config --services`.
 * @param {{ services?: { name: string }[] }} manifest - parsed deploy manifest.
 * @returns {string[]} infra service names, original order.
 */
export function infraServices(composeServices, manifest) {
  const skip = new Set((manifest.services ?? []).map((svc) => svc.name));
  skip.add('migrate');
  return composeServices.filter((name) => !skip.has(name));
}

/**
 * Arguments for `docker compose` that build and start only the given services.
 * @param {string[]} services - service names to start.
 * @returns {string[]} args after `docker`.
 */
export function composeUpArgs(services) {
  return ['compose', 'up', '-d', '--build', '--wait', ...services];
}

/**
 * Parse `docker compose ... --services` output.
 * @param {string} text - raw output.
 * @returns {string[]} trimmed non-empty lines.
 */
export function parseServiceLines(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * Line-buffering prefixer: emits `${label} ${line}` once per complete line.
 * @param {string} label - prefix label.
 * @param {(line: string) => void} write - sink for prefixed lines.
 * @returns {{ push(chunk: string): void, flush(): void }} the prefixer.
 */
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
