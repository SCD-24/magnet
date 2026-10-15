import { request } from 'node:https';
import type { NotifyRequest } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/workflow';

/** mTLS material presented to the channel gateway. */
export interface NotifyTls {
  cert: Buffer;
  key: Buffer;
  ca: Buffer;
}

/** POSTs a JSON body and resolves with the HTTP status. */
export type Transport = (url: string, body: string, tls: NotifyTls) => Promise<number>;

const REQUEST_TIMEOUT_MS = 10_000;
const OK_MIN = 200;
const OK_MAX = 300;
const CLIENT_ERROR_MAX = 500;
const CLIENT_ERROR_MIN = 400;

/** Transport over node:https with a client certificate. */
export const httpsTransport: Transport = (url, body, tls) =>
  new Promise((resolve, reject) => {
    const options = { method: 'POST', timeout: REQUEST_TIMEOUT_MS, ...tls };
    const headers = {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    };
    const req = request(url, { ...options, headers }, (res) => {
      res.resume();
      res.on('end', () => {
        resolve(res.statusCode ?? 0);
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('notify_timeout'));
    });
    req.on('error', reject);
    req.end(body);
  });

/**
 * Map an HTTP status to success, a non-retryable failure (4xx) or a retryable error.
 * @param status - HTTP status of the gateway response.
 */
export function checkStatus(status: number): void {
  if (status >= OK_MIN && status < OK_MAX) return;
  if (status >= CLIENT_ERROR_MIN && status < CLIENT_ERROR_MAX) {
    throw ApplicationFailure.nonRetryable(`notify_rejected_${String(status)}`, 'NotifyRejected');
  }
  throw new Error(`notify_failed_${String(status)}`);
}

/**
 * Create the deliverNotify function posting to the channel gateway over mTLS.
 * 5xx and network errors throw retryable errors; 4xx throws a non-retryable failure.
 * @param options - gateway notify URL and mTLS material.
 * @param transport - HTTP transport (injectable for tests).
 */
export function createNotifyClient(
  options: { url: string; tls: NotifyTls },
  transport: Transport = httpsTransport,
): (req: NotifyRequest) => Promise<void> {
  return async (req) => {
    checkStatus(await transport(options.url, JSON.stringify(req), options.tls));
  };
}
