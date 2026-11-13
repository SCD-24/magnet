/**
 * The "internet" of the egress gate end-to-end test: a TCP echo server on port 443 at an address the
 * proxy classes as public. The shipped proxy refuses every loopback and private destination on the
 * VM path and has no test route outside `cfg(test)`, so the upstream cannot sit on loopback. Instead
 * a throw-away Docker bridge routes one subnet of 198.20.0.0/16, which is outside the proxy's blocked
 * table, to a container on this machine. No proxy check is changed or bypassed, and the traffic never
 * leaves the host. Docker is already required by the CI Integration job (MinIO).
 */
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

/** The running upstream. */
export interface Upstream {
  /** IP literal to CONNECT to; the Guard treats it as an exact host. */
  host: string;
  /** Remove the container and the network. */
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

/** Create a bridge on a random subnet, retrying when another run holds that subnet. */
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

/**
 * Start the upstream.
 * @returns its address and how to stop it.
 * @throws Error when docker is missing or the upstream never echoes.
 */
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
