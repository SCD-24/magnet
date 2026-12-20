#!/usr/bin/env node
import console from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import tls from 'node:tls';
import { isEntry } from './is-entry.mjs';

const EXIT_OK = 0;
const EXIT_USAGE = 1;
const EXIT_TARGET = 2;
const FIRST_ARG_INDEX = 2;
const MAX_PORT = 65535;
const CONNECT_TIMEOUT_MS = 10_000;
const UNKNOWN = 'unknown';
const USAGE = `usage: node scripts/pq-probe.mjs [--servername <name>] [--ca <file>]
       [--cert <file> --key <file>] [--require-hybrid] <host:port>...
See the top of scripts/pq-probe.mjs and docs/security/pqc-status.md.`;

export class UsageError extends Error {}

export function parseTarget(text) {
  const match = /^(?:\[(?<v6>[^\]]+)\]|(?<name>[^:[\]]+)):(?<port>\d+)$/.exec(text);
  if (!match) throw new UsageError(`not a host:port: ${text}`);
  const port = Number(match.groups.port);
  if (port < 1 || port > MAX_PORT) throw new UsageError(`port out of range: ${text}`);
  return { host: match.groups.v6 ?? match.groups.name, port };
}

const VALUE_FLAGS = {
  '--servername': 'servername',
  '--ca': 'ca',
  '--cert': 'cert',
  '--key': 'key',
};

export function parseArgs(args) {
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

const HYBRID_GROUP = /^(?:X25519|SecP(?:256|384)r1)MLKEM(?:768|1024)$/i;
const CLASSICAL_GROUP = /^(?:X25519|X448|prime256v1|secp(?:256|384|521)r1|ffdhe\d+)$/i;

export function groupKind(name) {
  if (typeof name !== 'string') return 'other';
  if (HYBRID_GROUP.test(name)) return 'hybrid';
  return CLASSICAL_GROUP.test(name) ? 'classical' : 'other';
}

export function isHybrid(keyInfo) {
  return groupKind(keyInfo?.name) === 'hybrid';
}

export function describeSocket(socket) {
  const keyInfo = socket.getEphemeralKeyInfo();
  const cert = socket.getPeerX509Certificate();
  return {
    protocol: socket.getProtocol() ?? UNKNOWN,
    group: keyInfo?.name ?? UNKNOWN,
    hybrid: isHybrid(keyInfo),
    signature: cert?.signatureAlgorithm ?? cert?.signatureAlgorithmOid ?? UNKNOWN,
  };
}

export function formatLine(result) {
  const { host, port } = result.target;
  const name = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  if (!result.ok) return `${name} FAILED ${result.error}`;
  const { protocol, group, signature } = result.negotiated;
  const kind = groupKind(group);
  const label = kind === 'other' ? '' : ` (${kind})`;
  return `${name} protocol=${protocol} group=${group}${label} certificate-signature=${signature}`;
}

function isIp(host) {
  return /^[\d.]+$/.test(host) || host.includes(':');
}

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
