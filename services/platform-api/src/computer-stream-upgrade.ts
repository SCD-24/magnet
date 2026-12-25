import { HTTP_UNAVAILABLE } from '@magnet/service-kit';
import { STATUS_CODES } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { COMPUTER_STREAM_BEARER_PROTOCOL } from '@magnet/api-contract';
import { UPSTREAM_RETRY_AFTER_SECONDS } from './upstream-errors.js';

const BEARER_PREFIX = COMPUTER_STREAM_BEARER_PROTOCOL;

export function reject(socket: Duplex, status: number, code: string): void {
  const body = JSON.stringify({ code, message: code.replace(/_/g, ' ') });
  const head = [
    `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? 'Error'}`,
    'Content-Type: application/json',
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    'Connection: close',
  ];
  if (status === HTTP_UNAVAILABLE)
    head.push(`Retry-After: ${String(UPSTREAM_RETRY_AFTER_SECONDS)}`);
  socket.end(`${head.join('\r\n')}\r\n\r\n${body}`);
}

export function authorizationOf(req: IncomingMessage): string | undefined {
  if (req.headers.authorization) return req.headers.authorization;
  const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',');
  const bearer = offered.map((p) => p.trim()).find((p) => p.startsWith(BEARER_PREFIX));
  return bearer === undefined ? undefined : `Bearer ${bearer.slice(BEARER_PREFIX.length)}`;
}

export function pickProtocol(protocols: Set<string>): string | false {
  if (protocols.has('binary')) return 'binary';
  return [...protocols].find((p) => p.startsWith(BEARER_PREFIX)) ?? false;
}
