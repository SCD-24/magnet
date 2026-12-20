import { execFile } from 'node:child_process';
import { connect as netConnect } from 'node:net';
import { promisify } from 'node:util';
import { waitUntil } from './egress-gate-e2e-processes.js';

const run = promisify(execFile);
const IMAGE = 'alpine:3.20';
const ECHO_PORT = 443;
const ECHO_COMMAND = `exec nc -lk -p ${String(ECHO_PORT)} -e /bin/cat`;
const SUBNET_TRIES = 8;
const MAX_OCTET = 254;
const READY_MS = 60_000;
const PROBE_MS = 1_000;
const DOCKER_MS = 120_000;
const OVERLAP = 'overlap';

export interface Upstream {
  host: string;
  stop(): Promise<void>;
}

async function docker(args: string[]): Promise<void> {
  try {
    await run('docker', args, { timeout: DOCKER_MS });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`the egress gate e2e test needs docker (docker ${args[0]}): ${detail}`, {
      cause: error,
    });
  }
}

async function createNetwork(name: string): Promise<number> {
  for (let tries = SUBNET_TRIES; ; tries -= 1) {
    const octet = 1 + Math.floor(Math.random() * MAX_OCTET);
    try {
      await docker(['network', 'create', '--subnet', `198.20.${String(octet)}.0/24`, name]);
      return octet;
    } catch (error) {
      if (tries <= 1 || !String(error).includes(OVERLAP)) throw error;
    }
  }
}

async function echoes(host: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = netConnect({ host, port: ECHO_PORT, timeout: PROBE_MS });
    const finish = (ok: boolean): void => {
      socket.destroy();
      done(ok);
    };
    socket.once('connect', () => socket.write('ready\n'));
    socket.once('data', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function removeAll(container: string, network: string): Promise<void> {
  await docker(['rm', '--force', container]).finally(() => docker(['network', 'rm', network]));
}

export async function startUpstream(): Promise<Upstream> {
  const id = `egress-gate-e2e-${String(process.pid)}-${String(Date.now())}`;
  const octet = await createNetwork(id);
  const host = `198.20.${String(octet)}.2`;
  const placement = ['--network', id, '--ip', host, '--name', id];
  try {
    await docker(['run', '--detach', '--rm', ...placement, IMAGE, 'sh', '-c', ECHO_COMMAND]);
    await waitUntil(() => echoes(host), READY_MS, `echo upstream at ${host}`);
  } catch (error) {
    await removeAll(id, id);
    throw error;
  }
  return { host, stop: () => removeAll(id, id) };
}
