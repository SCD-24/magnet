#!/usr/bin/env node
/**
 * Prints what a TLS server negotiates with Node as the client. One line per target.
 * Usage: node scripts/pq-probe.mjs [--servername <name>] [--ca <file>] [--cert <file> --key <file>]
 *        [--require-hybrid] <host:port>...
 *
 * It uses Node's own TLS defaults and sets no group, so the line shows what a Node service of ours
 * would get from that server. It says nothing about what a Rust service negotiates (the Rust services
 * use another TLS library), and nothing about certificates or tokens. A group is labelled "hybrid"
 * only when its name is a classical group followed by ML-KEM (X25519MLKEM768, SecP256r1MLKEM768,
 * SecP384r1MLKEM1024). A well-known classical group is labelled "classical". Any other name is
 * printed as Node reports it, with no label.
 *
 * Exit codes: 0 when every target answered (also when a target is classical), 1 for a usage error,
 * 2 when any target failed (connection refused, timeout, certificate error, unreadable --ca, --cert
 * or --key file), with or without --require-hybrid. With --require-hybrid, 2 also when a target
 * answered with a group that is not a hybrid. The probe reads the key file given with --key and
 * never prints it. See docs/security/pqc-status.md.
 */
import console from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import tls from 'node:tls';
import { isEntry } from './is-entry.mjs';

const EXIT_OK = 0;
const EXIT_USAGE = 1;
/** A target failed, or with --require-hybrid a target did not negotiate a hybrid group. */
const EXIT_TARGET = 2;
/** argv index of the first user argument (after node and the script path). */
const FIRST_ARG_INDEX = 2;
const MAX_PORT = 65535;
const CONNECT_TIMEOUT_MS = 10_000;
const UNKNOWN = 'unknown';
const USAGE = `usage: node scripts/pq-probe.mjs [--servername <name>] [--ca <file>]
       [--cert <file> --key <file>] [--require-hybrid] <host:port>...
See the top of scripts/pq-probe.mjs and docs/security/pqc-status.md.`;

/** A bad command line. The message is shown to the user. */
export class UsageError extends Error {}

/**
 * @typedef {{ host: string, port: number }} Target
 * @typedef {{ targets: Target[], servername?: string, ca?: string, cert?: string, key?: string,
 *   requireHybrid: boolean, help: boolean }} Options
 * @typedef {'hybrid' | 'classical' | 'other'} GroupKind
 * @typedef {{ protocol: string, group: string, hybrid: boolean, signature: string }} Negotiated
 * @typedef {{ target: Target, ok: true, negotiated: Negotiated } | { target: Target, ok: false,
 *   error: string }} Result
 */

/**
 * Splits `host:port` or `[v6]:port`.
 * @param {string} text - the argument.
 * @returns {Target} host and port.
 */
export function parseTarget(text) {
  const match = /^(?:\[(?<v6>[^\]]+)\]|(?<name>[^:[\]]+)):(?<port>\d+)$/.exec(text);
  if (!match) throw new UsageError(`not a host:port: ${text}`);
  const port = Number(match.groups.port);
  if (port < 1 || port > MAX_PORT) throw new UsageError(`port out of range: ${text}`);
  return { host: match.groups.v6 ?? match.groups.name, port };
}

/** Flags that take a value, mapped to the option they set. */
const VALUE_FLAGS = {
  '--servername': 'servername',
  '--ca': 'ca',
  '--cert': 'cert',
  '--key': 'key',
};

/**
 * Parses the command line.
 * @param {string[]} args - arguments after the script path.
 * @returns {Options} the options.
 * @throws {UsageError} on an unknown flag, a missing value, a bad target, no target, or --cert without --key.
 */
export function parseArgs(args) {
  /** @type {Options} */
  const options = { targets: [], requireHybrid: false, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--require-hybrid') options.requireHybrid = true;
    else if (arg in VALUE_FLAGS) {
      i += 1;
      const value = args[i];
      if (value === undefined || value.startsWith('--'))
        throw new UsageError(`${arg} needs a value`);
      options[VALUE_FLAGS[arg]] = value;
    } else if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`);
    else options.targets.push(parseTarget(arg));
  }
  if (options.help) return options;
  if (options.targets.length === 0) throw new UsageError('give at least one host:port');
  if (Boolean(options.cert) !== Boolean(options.key))
    throw new UsageError('--cert and --key go together');
  return options;
}

/** A classical group followed by ML-KEM, for example X25519MLKEM768 or SecP384r1MLKEM1024. */
const HYBRID_GROUP = /^(?:X25519|SecP(?:256|384)r1)MLKEM(?:768|1024)$/i;
/** Classical groups as Node names them in getEphemeralKeyInfo(). */
const CLASSICAL_GROUP = /^(?:X25519|X448|prime256v1|secp(?:256|384|521)r1|ffdhe\d+)$/i;

/**
 * Sorts a key exchange group by its name. Node reports `{ type: 'TLSGroup', name: 'X25519MLKEM768' }`
 * for the hybrid and `{ type: 'ECDH', name: 'X25519' }` for X25519, so the type is not used. A name
 * that is neither a known hybrid nor a known classical group (a pure ML-KEM group, a name from a
 * newer OpenSSL, "unknown") is "other": the probe prints it unlabelled.
 * @param {string | undefined} name - group name.
 * @returns {GroupKind} hybrid, classical or other.
 */
export function groupKind(name) {
  if (typeof name !== 'string') return 'other';
  if (HYBRID_GROUP.test(name)) return 'hybrid';
  return CLASSICAL_GROUP.test(name) ? 'classical' : 'other';
}

/**
 * Whether a key exchange group is a hybrid of a classical group and ML-KEM.
 * @param {{ name?: string } | null | undefined} keyInfo - result of getEphemeralKeyInfo().
 * @returns {boolean} true only for a known hybrid name.
 */
export function isHybrid(keyInfo) {
  return groupKind(keyInfo?.name) === 'hybrid';
}

/**
 * Describes the negotiated connection of a connected TLS socket.
 * @param {import('node:tls').TLSSocket} socket - a connected socket.
 * @returns {Negotiated} protocol, key exchange group, hybrid flag, certificate signature algorithm.
 */
export function describeSocket(socket) {
  const keyInfo = socket.getEphemeralKeyInfo();
  const cert = socket.getPeerX509Certificate();
  return {
    protocol: socket.getProtocol() ?? UNKNOWN,
    group: keyInfo?.name ?? UNKNOWN,
    hybrid: isHybrid(keyInfo),
    // signatureAlgorithm exists from Node 24.9; before that only the OID is available.
    signature: cert?.signatureAlgorithm ?? cert?.signatureAlgorithmOid ?? UNKNOWN,
  };
}

/**
 * One output line for one target.
 * @param {Result} result - what the probe found.
 * @returns {string} the line, without a newline.
 */
export function formatLine(result) {
  const { host, port } = result.target;
  const name = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  if (!result.ok) return `${name} FAILED ${result.error}`;
  const { protocol, group, signature } = result.negotiated;
  const kind = groupKind(group);
  const label = kind === 'other' ? '' : ` (${kind})`;
  return `${name} protocol=${protocol} group=${group}${label} certificate-signature=${signature}`;
}

/**
 * Whether a host is an IP address (no SNI is sent for those).
 * @param {string} host - host name or address.
 * @returns {boolean} true for IPv4 and IPv6 literals.
 */
function isIp(host) {
  return /^[\d.]+$/.test(host) || host.includes(':');
}

/**
 * Builds the options for tls.connect. No group or version is set, so Node's defaults apply.
 * @param {Target} target - host and port.
 * @param {Partial<Options>} options - servername, ca, cert and key file paths.
 * @param {import('node:stream').Duplex | undefined} stream - a ready stream instead of TCP.
 * @returns {import('node:tls').ConnectionOptions} options for tls.connect.
 */
function connectOptions(target, options, stream) {
  const read = (file) => (file ? readFileSync(file) : undefined);
  return {
    ...(stream ? { socket: stream } : { host: target.host, port: target.port }),
    servername: options.servername ?? (isIp(target.host) ? undefined : target.host),
    ca: read(options.ca),
    cert: read(options.cert),
    key: read(options.key),
    timeout: CONNECT_TIMEOUT_MS,
  };
}

/**
 * Connects to one target with Node's TLS defaults and reports what was negotiated.
 * @param {Target} target - host and port.
 * @param {Partial<Options>} [options] - servername, ca, cert and key file paths.
 * @param {{ socket?: import('node:stream').Duplex }} [inject] - a ready stream instead of a TCP
 *   connection (tests use this; no socket is opened).
 * @returns {Promise<Result>} the result; never rejects.
 */
export function probe(target, options = {}, inject = {}) {
  return new Promise((resolve) => {
    let socket;
    const fail = (error) => {
      socket?.destroy();
      resolve({ target, ok: false, error: error.code ?? error.message });
    };
    try {
      socket = tls.connect(connectOptions(target, options, inject.socket));
    } catch (error) {
      fail(error);
      return;
    }
    socket.once('secureConnect', () => {
      const negotiated = describeSocket(socket);
      socket.destroy();
      resolve({ target, ok: true, negotiated });
    });
    socket.once('timeout', () => fail(new Error('timeout')));
    socket.once('error', fail);
  });
}

/**
 * Runs the probe for every target and prints one line each.
 * @param {string[]} args - arguments after the script path.
 * @returns {Promise<number>} the exit code.
 */
export async function run(args) {
  let options;
  try {
    options = parseArgs(args);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`pq-probe: ${error.message}`);
    console.error(
      'usage: node scripts/pq-probe.mjs [options] <host:port>...  (--help for options)',
    );
    return EXIT_USAGE;
  }
  if (options.help) {
    console.log(USAGE);
    return EXIT_OK;
  }
  let code = EXIT_OK;
  for (const target of options.targets) {
    const result = await probe(target, options);
    console.log(formatLine(result));
    if (!result.ok || (options.requireHybrid && !result.negotiated.hybrid)) code = EXIT_TARGET;
  }
  return code;
}

if (isEntry(process.argv[1], import.meta.url)) {
  process.exitCode = await run(process.argv.slice(FIRST_ARG_INDEX));
}
