/**
 * Pure helpers for the all-services dev runner: turns deploy/services.yaml plus .env into
 * host-run process specs (localhost endpoints, host TLS paths). Performs no I/O.
 */
import path from 'node:path';
import { interpolate } from './dev-all-env.mjs';
import { bindMountHostPath, restUnder } from './dev-all-mounts.mjs';
import { resolveTlsDir, secretFilesOf, tlsSpec } from './dev-all-tls.mjs';
import { stampVmGate } from './gen-deploy.mjs';

const INFRA_HOSTS = ['postgres', 'keycloak', 'temporal', 'vault', 'minio', 'spire-server'];
const DEFAULT_PG_PORT = '5432';
const COMPOSE_PG_ADDRESS = /postgres:5432/g;
// Compose's `?sslmode=..&sslrootcert=<container path>` DATABASE_URL query: dropped for host processes (plain localhost URL).
const COMPOSE_DB_TLS_QUERY =
  /^(postgres:\/\/[^?]*)\?sslmode=[^&]*&sslrootcert=\/var\/run\/magnet\/tls\/[^&]*$/;
const LOCALHOST = 'localhost';
const UNKNOWN_EXIT_CODE = -1;
const UNIX_SOCKET_SCHEME = 'unix://';
const SOCKET_BASENAME = /\.sock$/;
const VOLUME_SPEC_SEPARATOR = ':';
/** Build-arg prefix a static service's dev server receives as env. */
const VITE_PREFIX = 'VITE_';
/** Keys that only work alongside a dropped key (agent-worker rejects Guard keys without a SVID source). */
const COUPLED_KEYS = { SPIRE_AGENT_ADMIN_SOCKET: ['GUARD_URL', 'GUARD_TLS_CA'] };
/**
 * Compose env keys that name a CA file for Vault's TLS listener (#819). Compose points them at the
 * mTLS bundle in the container; a host process trusts the Compose dev CA (the one that signed
 * Vault's certificate) instead, not the separate CA `dev:all` makes for its own mTLS.
 */
const VAULT_CA_KEYS = new Set(['VAULT_CACERT', 'NODE_EXTRA_CA_CERTS']);
/** Where Compose's tls-init writes its dev CA when `MAGNET_TLS_DIR` is empty, relative to deploy/compose. */
const COMPOSE_TLS_DIR_DEFAULT = '../../infra/tls/dev';

/**
 * Host path of the Compose dev CA certificate (`<MAGNET_TLS_DIR>/ca.crt`, 0644, written by the
 * `tls-init` one-shot). It signed Vault's TLS certificate, so host processes trust it for Vault
 * (#819). The vault/ca.crt copy is not used: `vault-volume-init` makes that directory private to
 * the Vault user.
 * @param {string} composeDir - absolute deploy/compose directory.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @returns {string} absolute path of the CA certificate.
 */
export function composeVaultCaPath(composeDir, dotenv) {
  const dir = dotenv.MAGNET_TLS_DIR || COMPOSE_TLS_DIR_DEFAULT;
  return path.resolve(composeDir, dir, 'ca.crt');
}

/**
 * Escape a string for use inside a RegExp.
 * @param {string} text - raw text.
 * @returns {string} escaped text.
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Map a container mTLS/secret-file path to its host path, or undefined when unrelated.
 * @param {string} value - env value.
 * @param {any} svc - manifest service.
 * @param {string} tlsBase - host TLS directory.
 * @returns {string | undefined} host path.
 */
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
 * Whether a value is a socket address (a `unix://` URL or a `.sock` path) inside a Compose named
 * volume (a socket shared between containers), which does not exist for a host process. Other
 * values inside a named volume (state dirs) stay. Bind mounts (`.`, `/` or `$` sources) are excluded.
 * @param {string} value - env value, optionally a `unix://` address.
 * @param {any} svc - manifest service.
 * @returns {boolean} true when the host cannot reach it.
 */
function inNamedVolume(value, svc) {
  const isUnixUrl = value.startsWith(UNIX_SOCKET_SCHEME);
  if (!isUnixUrl && !SOCKET_BASENAME.test(value)) return false;
  const target = isUnixUrl ? value.slice(UNIX_SOCKET_SCHEME.length) : value;
  return (svc.compose?.volumes ?? []).some((spec) => {
    const [source, mountPath] = spec.split(VOLUME_SPEC_SEPARATOR);
    return !/^[./$]/.test(source) && restUnder(target, mountPath) !== undefined;
  });
}

/**
 * Rewrite a container-network value for a process running on the host: TLS and secret paths,
 * bind-mounted folders, then hostnames.
 * @param {string} value - env value.
 * @param {any} svc - manifest service.
 * @param {{ hosts: string[], tlsBase: string, pgPort: string, composeDir: string, dotenv: Record<string, string> }} ctx - localization context.
 * @returns {string} localized value.
 */
function localize(value, svc, ctx) {
  const hostPath = localizePath(value, svc, ctx.tlsBase) ?? bindMountHostPath(value, svc, ctx);
  if (hostPath !== undefined) return hostPath;
  const withPg = value.replace(COMPOSE_PG_ADDRESS, `${LOCALHOST}:${ctx.pgPort}`);
  return localizeHosts(withPg.replace(COMPOSE_DB_TLS_QUERY, '$1'), ctx.hosts);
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
 * Manifest env (non-empty, localized), then ports.
 * @param {any} svc - manifest service.
 * @param {any} ctx - localization context.
 * @returns {Record<string, string>} env.
 */
function manifestEnv(svc, ctx) {
  const env = {};
  for (const [key, value] of Object.entries(svc.env ?? {})) {
    if (value !== '') env[key] = localize(value, svc, ctx);
  }
  if (svc.ports?.http !== undefined) env.PORT = String(svc.ports.http);
  if (svc.ports?.grpc !== undefined) env.GRPC_PORT = String(svc.ports.grpc);
  return env;
}

/**
 * Non-empty .env values (verbatim) for the manifest env keys; applied last, so they win over
 * compose.env too.
 * @param {any} svc - manifest service.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @returns {Record<string, string>} env.
 */
function dotenvOverrides(svc, dotenv) {
  const env = {};
  for (const key of Object.keys(svc.env ?? {})) if (dotenv[key]) env[key] = dotenv[key];
  return env;
}

/**
 * Compose-only env entries: interpolated against .env, localized, empties dropped. Values inside
 * a named volume (container-only sockets) are dropped, with the keys COUPLED_KEYS ties to them.
 * @param {any} svc - manifest service.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @param {any} ctx - localization context.
 * @returns {Record<string, string>} env.
 */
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

/**
 * Env for a static service: its VITE_* build args, interpolated, empties dropped. Other build
 * args (GIT_SHA, BUILT_AT) are image-only, so the dev server shows no version.
 * @param {any} svc - manifest service.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @returns {Record<string, string>} env.
 */
function staticEnv(svc, dotenv) {
  const env = {};
  for (const [key, raw] of Object.entries(svc.build?.args ?? {})) {
    if (!key.startsWith(VITE_PREFIX)) continue;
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
      : {
          ...manifestEnv(svc, ctx),
          ...composeOverrides(svc, dotenv, ctx),
          ...dotenvOverrides(svc, dotenv),
        };
  return { name: svc.name, ...commandFor(svc), env };
}

/**
 * Host processes cannot run Firecracker (root, /dev/kvm): unless .env sets VM_DRIVER,
 * computer-runtime uses the fake driver. Whenever the effective driver is fake, agents are not
 * offered computer tools unless .env sets COMPUTER_VMS_AVAILABLE explicitly.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @returns {Record<string, string>} dotenv with the host defaults filled in.
 */
function withHostDefaults(dotenv) {
  const driver = dotenv.VM_DRIVER || 'fake';
  if (driver !== 'fake') return dotenv;
  return {
    ...dotenv,
    VM_DRIVER: driver,
    COMPUTER_VMS_AVAILABLE: dotenv.COMPUTER_VMS_AVAILABLE || 'false',
  };
}

/**
 * One host-run process spec per manifest service, in manifest order.
 * @param {{ services: any[] }} manifest - parsed deploy/services.yaml.
 * @param {Record<string, string>} rawDotenv - parsed .env.
 * @param {{ composeDir: string, tlsDir?: string }} options - absolute deploy/compose path and an
 *   optional TLS directory override.
 * @returns {{ name: string, command: string, args: string[], env: Record<string, string> }[]} specs.
 */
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

/**
 * Expected infra services that are neither running nor completed, order preserved.
 * @param {string[]} expected - expected service names.
 * @param {string[]} running - running service names.
 * @param {string[]} [completed] - one-shot services that exited with code 0.
 * @returns {string[]} missing names.
 */
export function missingInfra(expected, running, completed = []) {
  const satisfied = new Set([...running, ...completed]);
  return expected.filter((name) => !satisfied.has(name));
}

/**
 * Normalise one `docker compose ps --format json` object.
 * @param {any} raw - parsed JSON object.
 * @returns {{ service: string, state: string, exitCode: number, health: string } | undefined}
 *   entry (health is '' without a healthcheck), or undefined when it has no service name.
 */
function toPsEntry(raw) {
  if (typeof raw?.Service !== 'string') return undefined;
  return {
    service: raw.Service,
    state: String(raw.State ?? '').toLowerCase(),
    exitCode: Number.isInteger(raw.ExitCode) ? raw.ExitCode : UNKNOWN_EXIT_CODE,
    health: String(raw.Health ?? '').toLowerCase(),
  };
}

/**
 * Parse `docker compose ps --all --format json` output: a JSON array (older Compose) or one JSON
 * object per line (Compose 2.21+).
 * @param {string} text - raw stdout.
 * @returns {{ service: string, state: string, exitCode: number, health: string }[]} entries; an
 *   unknown exit code is -1 so it never counts as success.
 */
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

/**
 * Split parsed `compose ps` entries into running services and one-shots that exited 0.
 * @param {{ service: string, state: string, exitCode: number }[]} entries - parsed entries.
 * @returns {{ running: string[], completed: string[] }} deduped names, order preserved.
 */
export function infraStatus(entries) {
  const names = (keep) => [...new Set(entries.filter(keep).map((entry) => entry.service))];
  return {
    running: names((entry) => entry.state === 'running'),
    completed: names((entry) => entry.state === 'exited' && entry.exitCode === 0),
  };
}

/**
 * Readiness of started services, by `docker compose up --wait` rules except that a one-shot that
 * exited 0 counts as done. Compose's `--wait` fails on that exit whenever no selected service
 * depends on the one-shot with `service_completed_successfully` (computer-cold-tier-init,
 * vault-init, minio-init, temporal-init, spire-bootstrap, keycloak-realm-security under infra:up).
 * @param {string[]} services - service names that must be ready.
 * @param {{ service: string, state: string, exitCode: number, health: string }[]} entries -
 *   parsed `compose ps --all` entries.
 * @param {ReadonlySet<string>} oneShots - services that run to completion (see `oneShotServices`);
 *   only these may be ready by exiting 0. Any other service that exited is a failure.
 * @returns {{ failed: string[], pending: string[] }} failed: `name: reason`; pending: names still
 *   starting (or without a container yet). Both empty means every service is ready.
 */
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

/**
 * Compose services that run to completion. The repo marks them with the literal `restart: 'no'`;
 * long-running services use `${MAGNET_RESTART_POLICY:-...}` (a different string), so a
 * deployment's restart policy never reclassifies one. docker-compose.yml's "One-shot" comments
 * agree with the set.
 * @param {{ services?: Record<string, { restart?: unknown }> }} compose - parsed docker-compose.yml.
 * @returns {Set<string>} one-shot service names.
 */
export function oneShotServices(compose) {
  const entries = Object.entries(compose.services ?? {});
  return new Set(entries.filter(([, svc]) => svc.restart === 'no').map(([name]) => name));
}

/**
 * Why a container can no longer become ready, if it cannot.
 * @param {{ state: string, exitCode: number, health: string }} entry - one container.
 * @param {boolean} oneShot - whether the service is a one-shot (may exit 0).
 * @returns {string | undefined} reason, or undefined while it is ready or may still become so.
 */
function containerProblem(entry, oneShot) {
  if (entry.state === 'exited' && (entry.exitCode !== 0 || !oneShot)) {
    return `exited (${entry.exitCode})`;
  }
  if (entry.state === 'dead') return 'dead';
  if (entry.state === 'running' && entry.health === 'unhealthy') return 'unhealthy';
  return undefined;
}

/**
 * Whether a container is ready: a one-shot that exited 0, or running and healthy (or without a
 * healthcheck).
 * @param {{ state: string, exitCode: number, health: string }} entry - one container.
 * @param {boolean} oneShot - whether the service is a one-shot.
 * @returns {boolean} ready.
 */
function containerReady(entry, oneShot) {
  if (entry.state === 'exited') return oneShot && entry.exitCode === 0;
  return entry.state === 'running' && (entry.health === '' || entry.health === 'healthy');
}

/**
 * Compose services that are pure infrastructure: not manifest app services, not `migrate` or
 * `tls-init`.
 * @param {string[]} composeServices - names from `docker compose config --services`.
 * @param {{ services?: { name: string }[] }} manifest - parsed deploy manifest.
 * @returns {string[]} infra service names, original order.
 */
export function infraServices(composeServices, manifest) {
  const skip = new Set((manifest.services ?? []).map((svc) => svc.name));
  skip.add('migrate');
  // dev:all makes its own TLS material under infra/tls/dev-all; the Compose tls-init one-shot is not needed.
  skip.add('tls-init');
  return composeServices.filter((name) => !skip.has(name));
}

/**
 * Arguments for `docker compose` that build and start only the given services. No `--wait`: it
 * fails when a one-shot nothing selected depends on exits 0; infra:up waits with infraReadiness.
 * @param {string[]} services - service names to start.
 * @returns {string[]} args after `docker`.
 */
export function composeUpArgs(services) {
  return ['compose', 'up', '-d', '--build', ...services];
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
