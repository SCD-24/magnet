import { Code, ConnectError } from '@connectrpc/connect';
import { EgressAbortedError, EgressTimeoutError, ResponseTooLargeError } from '../egress-client.js';
import type { EgressResponse } from '../egress-client.js';
import type { Connector, ConnectorInput } from '../executor.js';

const STATUS_FORBIDDEN = 403;
const DENIED_REASON = 'denied';
const JSON_CONTENT_TYPE = 'application/json';
const HTTP_MAX_BYTES = 16_777_216;

export interface HttpResult {
  status: number;
  body: string;
}

function egressReason(body: Buffer): string {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    const reason = (parsed as { reason?: unknown } | null)?.reason;
    return typeof reason === 'string' && /^[a-z0-9_]+$/i.test(reason) ? reason : DENIED_REASON;
  } catch {
    return DENIED_REASON;
  }
}

function transportError(e: unknown): ConnectError {
  if (e instanceof ResponseTooLargeError) {
    return new ConnectError('egress_response_too_large', Code.ResourceExhausted);
  }
  if (e instanceof EgressTimeoutError || e instanceof EgressAbortedError) {
    return new ConnectError('egress_timeout', Code.DeadlineExceeded);
  }
  return new ConnectError('egress_unavailable', Code.Unavailable);
}

export async function sendThroughEgress(
  input: ConnectorInput,
  postBody: Uint8Array,
): Promise<HttpResult> {
  const isPost = input.method === 'POST';
  let res: EgressResponse;
  try {
    res = await input.egressFetch(input.destination, {
      method: input.method,
      body: isPost ? postBody : undefined,
      headers: isPost ? { 'content-type': JSON_CONTENT_TYPE } : {},
      maxBytes: HTTP_MAX_BYTES,
    });
  } catch (e) {
    throw transportError(e);
  }
  if (res.status === STATUS_FORBIDDEN) {
    throw new ConnectError(`egress_${egressReason(res.body)}`, Code.PermissionDenied);
  }
  return { status: res.status, body: res.body.toString('utf8') };
}

export function createHttpConnector(): Connector {
  return {
    execute: (input) => sendThroughEgress(input, input.rawArguments),
  };
}
