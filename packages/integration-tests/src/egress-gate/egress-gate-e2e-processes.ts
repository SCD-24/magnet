/**
 * Child-process plumbing for the egress gate end-to-end test: builds the two real binaries with
 * cargo, starts them with an explicit environment, keeps their JSON log lines in memory and always
 * kills them. A missing tool or binary throws; nothing here ever skips.
 */
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer, connect as netConnect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const CARGO_OUTPUT_BYTES = 268_435_456;
const BUILD_ERROR_CHARS = 500;
const POLL_MS = 50;
const READY_MS = 30_000;
const LOG_TAIL_LINES = 20;
const LOOPBACK = '127.0.0.1';

/** Paths of the built service binaries. */
export interface Binaries {
  egressProxy: string;
  policyGuard: string;
}

/** One parsed tracing line: `target` plus the event's `fields`. */
export interface LogLine {
  target?: string;
  fields?: Record<string, unknown>;
}

/**
 * Poll `check` until it returns a value other than undefined or false.
 * @param check - condition; may be async.
 * @param ms - deadline.
 * @param what - named in the timeout error.
 * @returns the condition's value.
 */
export async function waitUntil<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  ms: number,
  what: string,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error(`timed out after ${String(ms)} ms: ${what}`);
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

/**
 * An ephemeral loopback port that was free a moment ago: the binaries take numeric ports only.
 * @returns the port.
 */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, LOOPBACK, done);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

function artifactPaths(stdout: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    const msg = JSON.parse(line) as { target?: { name?: string }; executable?: string | null };
    if (msg.executable && msg.target?.name) found.set(msg.target.name, msg.executable);
  }
  return found;
}

function requireArtifact(found: Map<string, string>, name: string): string {
  const path = found.get(name);
  if (path === undefined) throw new Error(`cargo build produced no ${name} binary`);
  return path;
}

/**
 * Build both binaries (a no-op when current), so a run never tests a stale one.
 * @returns where cargo put them.
 * @throws Error when cargo is missing or the build fails.
 */
export async function buildBinaries(): Promise<Binaries> {
  const args = ['build', '--message-format=json', '-p', 'egress-proxy', '-p', 'policy-guard'];
  try {
    const opts = { cwd: REPO_ROOT, maxBuffer: CARGO_OUTPUT_BYTES };
    const { stdout } = await run('cargo', [...args, '--bins'], opts);
    const found = artifactPaths(stdout);
    return {
      egressProxy: requireArtifact(found, 'egress-proxy'),
      policyGuard: requireArtifact(found, 'policy-guard'),
    };
  } catch (error) {
    const reason =
      error instanceof Error ? error.message.slice(0, BUILD_ERROR_CHARS) : String(error);
    throw new Error(`the egress gate e2e test needs cargo to build its binaries: ${reason}`, {
      cause: error,
    });
  }
}

const running = new Set<ChildProcess>();
process.on('exit', () => running.forEach((child) => child.kill('SIGKILL')));

function parseLine(line: string): LogLine | undefined {
  try {
    return JSON.parse(line) as LogLine;
  } catch {
    return undefined;
  }
}

/** A running service binary and what it has logged so far. */
export class ServiceProcess {
  private readonly raw: string[] = [];
  private pending = '';
  private exit: string | undefined;
  private readonly finished: Promise<void>;

  /**
   * @param name - named in errors.
   * @param child - the spawned process.
   * @param secrets - removed from any log text placed in an error.
   */
  constructor(
    readonly name: string,
    private readonly child: ChildProcess,
    private readonly secrets: readonly string[],
  ) {
    running.add(child);
    child.stdout?.on('data', (chunk: Buffer) => this.take(chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.take(chunk));
    this.finished = new Promise((done) => {
      child.once('error', (err) => this.finish(err.message, done));
      child.once('exit', (code, signal) => this.finish(String(code ?? signal), done));
    });
  }

  private finish(how: string, done: () => void): void {
    this.exit = how;
    running.delete(this.child);
    done();
  }

  private take(chunk: Buffer): void {
    const lines = (this.pending + chunk.toString('utf8')).split('\n');
    this.pending = lines.pop() ?? '';
    this.raw.push(...lines);
  }

  /** @returns every JSON log line so far. */
  logs(): LogLine[] {
    return this.raw.map(parseLine).filter((line) => line !== undefined);
  }

  /** @returns how it exited, or undefined while it runs. */
  exited(): string | undefined {
    return this.exit;
  }

  /** @returns the last log lines with known secrets removed, for an error message. */
  tail(): string {
    const text = this.raw.slice(-LOG_TAIL_LINES).join('\n');
    return this.secrets.reduce((out, secret) => out.replaceAll(secret, '***'), text);
  }

  /** Kill it (idempotent) and wait for the exit. */
  async kill(): Promise<void> {
    if (this.exit === undefined) this.child.kill('SIGKILL');
    await this.finished;
  }
}

/**
 * Start a binary with exactly `env`: nothing leaks in from the test's own environment.
 * @param name - named in errors.
 * @param bin - executable path.
 * @param env - the whole environment.
 * @param secrets - removed from log text placed in errors.
 * @returns the running process.
 */
export function startProcess(
  name: string,
  bin: string,
  env: NodeJS.ProcessEnv,
  secrets: readonly string[] = [],
): ServiceProcess {
  const child = spawn(bin, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new ServiceProcess(name, child, secrets);
}

async function tcpOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = netConnect(port, LOOPBACK);
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

async function healthy(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://${LOOPBACK}:${String(port)}/healthz`)).ok;
  } catch {
    return false;
  }
}

/**
 * Wait for the health endpoint and a listening gRPC port; fails at once when the process dies.
 * @param proc - the process.
 * @param ports - its health and gRPC ports.
 * @param ports.health - health HTTP port.
 * @param ports.grpc - gRPC port.
 * @throws Error naming the exit and the log tail.
 */
export async function waitReady(
  proc: ServiceProcess,
  ports: { health: number; grpc: number },
): Promise<void> {
  const ready = async (): Promise<boolean> => {
    const exit = proc.exited();
    if (exit !== undefined) {
      throw new Error(`${proc.name} exited during startup (${exit}):\n${proc.tail()}`);
    }
    return (await healthy(ports.health)) && tcpOpen(ports.grpc);
  };
  await waitUntil(ready, READY_MS, `${proc.name} to become ready`);
}
