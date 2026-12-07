/**
 * What computer-runtime's relay does on the proxy's guest-VM listener: mTLS as a workload, the
 * `MAGNET-VM 2` preamble and agent line, then an HTTP CONNECT. After a 200 the socket is a tunnel.
 */
import { connect as tlsConnect } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import type { Leaf } from './egress-gate-e2e-pki.js';

const LOOPBACK = '127.0.0.1';
const HTTPS_PORT = 443;
const ANSWER_MS = 15_000;
const ECHO_MS = 5_000;
const HEAD_END = '\r\n\r\n';
const STATUS_OK = 200;

/** Who connects, as whom and to where. */
export interface VmTarget {
  port: number;
  peer: Leaf;
  userId: string;
  agentId: string;
  /** The VM the relay names; the Guard must place the agent on it. */
  vmId: string;
  host: string;
}

/** The proxy's answer to a CONNECT. */
export interface VmAnswer {
  status: number;
  /** `reason` of the JSON refusal body. */
  reason?: string;
  /** The open tunnel, on a 200. */
  tunnel?: Tunnel;
}

/** Buffers a socket's bytes and lets callers wait for a shape in them. */
class Reader {
  private text = '';
  private ended = false;
  private readonly waiters = new Set<() => void>();

  constructor(socket: TLSSocket) {
    socket.on('data', (chunk: Buffer) => {
      this.text += chunk.toString('latin1');
      this.notify();
    });
    socket.on('error', () => undefined);
    socket.once('close', () => {
      this.ended = true;
      this.notify();
    });
  }

  private notify(): void {
    this.waiters.forEach((waiter) => waiter());
  }

  /** Resolve with the first defined `read` of the buffer; `consume` is how much of it was used. */
  until<T>(read: (text: string) => { value: T; consume: number } | undefined, ms: number) {
    return new Promise<T>((done, fail) => {
      const finish = (act: () => void): void => {
        clearTimeout(timer);
        this.waiters.delete(check);
        act();
      };
      const check = (): void => {
        const got = read(this.text);
        if (got !== undefined) {
          this.text = this.text.slice(got.consume);
          finish(() => done(got.value));
        } else if (this.ended) finish(() => fail(new Error('connection closed')));
      };
      const timer = setTimeout(() => finish(() => fail(new Error('no answer in time'))), ms);
      this.waiters.add(check);
      check();
    });
  }
}

/** A live CONNECT tunnel to the echo upstream. */
export class Tunnel {
  /** Resolves when the connection has closed. */
  readonly closed: Promise<void>;

  constructor(
    private readonly socket: TLSSocket,
    private readonly reader: Reader,
  ) {
    this.closed = new Promise((done) => socket.once('close', () => done()));
  }

  /**
   * Send `text` and wait for it to come back from the upstream.
   * @param text - unique text.
   */
  async echo(text: string): Promise<void> {
    this.socket.write(`${text}\n`);
    await this.reader.until((seen) => {
      const at = seen.indexOf(text);
      return at === -1 ? undefined : { value: true, consume: at + text.length };
    }, ECHO_MS);
  }

  /** Close from this side. */
  close(): void {
    this.socket.destroy();
  }
}

function parseAnswer(text: string): { value: VmAnswer; consume: number } | undefined {
  const headEnd = text.indexOf(HEAD_END);
  if (headEnd === -1) return undefined;
  const head = text.slice(0, headEnd);
  const status = Number(head.split(' ')[1]);
  const length = Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0);
  const bodyStart = headEnd + HEAD_END.length;
  if (text.length < bodyStart + length) return undefined;
  const body = text.slice(bodyStart, bodyStart + length);
  const reason = length > 0 ? (JSON.parse(body) as { reason?: string }).reason : undefined;
  const value = reason === undefined ? { status } : { status, reason };
  return { value, consume: bodyStart + length };
}

function open(target: VmTarget): TLSSocket {
  const { cert, key, ca } = target.peer;
  return tlsConnect({ host: LOOPBACK, port: target.port, servername: 'localhost', cert, key, ca });
}

function head(target: VmTarget): string {
  const authority = `${target.host}:${String(HTTPS_PORT)}`;
  return (
    `MAGNET-VM 2 ${target.vmId} ${target.userId}\r\n` +
    `MAGNET-AGENT ${target.agentId}\r\n` +
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`
  );
}

/**
 * Send one CONNECT through the VM listener.
 * @param target - peer, identity and destination.
 * @returns the proxy's answer, with the tunnel on a 200; the socket is closed otherwise.
 * @throws Error when the connection closes with no HTTP answer.
 */
export async function connectThroughProxy(target: VmTarget): Promise<VmAnswer> {
  const socket = open(target);
  const reader = new Reader(socket);
  socket.once('secureConnect', () => socket.write(head(target)));
  const answer = await reader.until(parseAnswer, ANSWER_MS).catch((error: unknown) => {
    socket.destroy();
    throw error;
  });
  if (answer.status === STATUS_OK) return { ...answer, tunnel: new Tunnel(socket, reader) };
  socket.destroy();
  return answer;
}
