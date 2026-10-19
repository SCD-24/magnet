import { Code, ConnectError } from '@connectrpc/connect';
import {
  DEFAULT_MAX_BYTES,
  EgressAbortedError,
  EgressTimeoutError,
  ResponseTooLargeError,
} from '../egress-client.js';
import type { EgressResponse } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';

const STATUS_FORBIDDEN = 403;
const STATUS_BAD_GATEWAY = 502;
const STATUS_GATEWAY_TIMEOUT = 504;
const TIMEOUT_REASON = 'timeout';

/** Reason codes the egress proxy sends with a 502/504 (forward.rs). */
const PROXY_GATEWAY_REASONS = new Set([
  'upstream_timeout',
  'response_too_large',
  'upstream_unreachable',
  'credential_unavailable',
  'destination_private',
]);

/** An expected failure, returned to the model as a successful result `{error}`. */
export interface ExpectedFailure {
  error: string;
}

/**
 * Reason code of an egress-proxy refusal body (`{"reason":"<code>"}`).
 * @param body - raw response body.
 * @returns the reason, or undefined when the body is not JSON with a well-formed string reason.
 */
export function proxyReason(body: Buffer): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    const reason = (parsed as { reason?: unknown } | null)?.reason;
    return typeof reason === 'string' && /^[a-z0-9_]+$/i.test(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}

function proxyFailure(res: EgressResponse): ExpectedFailure | undefined {
  const gateway = res.status === STATUS_BAD_GATEWAY || res.status === STATUS_GATEWAY_TIMEOUT;
  if (res.status !== STATUS_FORBIDDEN && !gateway) return undefined;
  const reason = proxyReason(res.body);
  if (reason === undefined) return undefined;
  if (gateway && !PROXY_GATEWAY_REASONS.has(reason)) return undefined;
  return { error: reason };
}

/**
 * GET through egress, turning expected failures (egress refusals, timeout, aborted transfer,
 * oversized body) into `{error}` values. A site's own 403 is not a refusal: only a JSON body
 * with a string `reason` is. Other transport failures throw Unavailable `egress_unavailable`.
 * @param input - connector input.
 * @param url - absolute URL to request.
 * @param headers - request headers.
 * @returns the response, or an expected failure.
 */
export async function getThroughEgress(
  input: ConnectorInput,
  url: string,
  headers: Record<string, string>,
): Promise<EgressResponse | ExpectedFailure> {
  let res: EgressResponse;
  try {
    res = await input.egressFetch(url, { method: 'GET', headers, maxBytes: DEFAULT_MAX_BYTES });
  } catch (e) {
    if (e instanceof ResponseTooLargeError) return { error: e.reason };
    if (e instanceof EgressTimeoutError || e instanceof EgressAbortedError) {
      return { error: TIMEOUT_REASON };
    }
    throw new ConnectError('egress_unavailable', Code.Unavailable);
  }
  if (res.body.length > DEFAULT_MAX_BYTES) return { error: 'response_too_large' };
  return proxyFailure(res) ?? res;
}

/**
 * Separate an {@link ExpectedFailure} from a response.
 * @param r - result of {@link getThroughEgress}.
 * @returns true when `r` is a failure.
 */
export function isFailure(r: EgressResponse | ExpectedFailure): r is ExpectedFailure {
  return 'error' in r;
}

/**
 * First value of a response header.
 * @param res - egress response.
 * @param name - lower-case header name.
 * @returns the value, if present.
 */
export function headerOf(res: EgressResponse, name: string): string | undefined {
  const v = res.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
