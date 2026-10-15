import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { ChannelMessageRequest } from '@magnet/runtime-contracts';
import type { GrpcTlsOptions } from '@magnet/service-kit';

const HTTP_SUCCESS_MIN = 200;
const HTTP_SUCCESS_MAX = 299;
const INGEST_PATH = '/v1/channel-messages';

/** Client for event-ingestion's channel message endpoint. */
export interface IngestionClient {
  /** POST a channel message; rejects on a non-2xx answer. */
  postChannelMessage(message: ChannelMessageRequest): Promise<void>;
}

/**
 * Create an ingestion client; uses the client certificate for https URLs.
 * @param baseUrl - INGESTION_URL.
 * @param tls - gateway mTLS material.
 */
export function createIngestionClient(baseUrl: string, tls?: GrpcTlsOptions): IngestionClient {
  const url = new URL(INGEST_PATH, baseUrl);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const options =
    url.protocol === 'https:' && tls ? { cert: tls.cert, key: tls.key, ca: tls.ca } : {};
  return { postChannelMessage: (message) => postJson(send, url, options, message) };
}

function postJson(
  send: typeof httpRequest,
  url: URL,
  options: object,
  message: ChannelMessageRequest,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(message);
    const req = send(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json' }, ...options },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        const ok = status >= HTTP_SUCCESS_MIN && status <= HTTP_SUCCESS_MAX;
        res.on('end', () =>
          ok ? resolve() : reject(new Error(`ingestion responded ${String(status)}`)),
        );
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}
