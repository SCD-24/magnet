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
const UPSTREAM_TIMEOUT_REASON = 'upstream_timeout';
const UPSTREAM_ABORTED_REASON = 'upstream_aborted';
const ABORT_CLOCK_SLACK_MS = 50;

const PROXY_GATEWAY_REASONS = new Set([
  'upstream_timeout',
  'response_too_large',
  'upstream_unreachable',
  'credential_unavailable',
  'destination_private',
]);

export interface ExpectedFailure {
  error: string;
}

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

export async function getThroughEgress(
  input: ConnectorInput,
  url: string,
  headers: Record<string, string>,
  totalTimeoutMs?: number,
  proxyTimeoutMs?: number,
): Promise<EgressResponse | ExpectedFailure> {
  const started = Date.now();
  let res: EgressResponse;
  try {
    res = await fetchWithin(input, url, headers, totalTimeoutMs);
  } catch (e) {
    if (e instanceof ResponseTooLargeError) return { error: e.reason };
    if (e instanceof EgressTimeoutError) return { error: TIMEOUT_REASON };
    if (e instanceof EgressAbortedError) {
      const atBudget =
        proxyTimeoutMs !== undefined &&
        Date.now() - started >= proxyTimeoutMs - ABORT_CLOCK_SLACK_MS;
      return { error: atBudget ? UPSTREAM_TIMEOUT_REASON : UPSTREAM_ABORTED_REASON };
    }
    throw new ConnectError('egress_unavailable', Code.Unavailable);
  }
  if (res.body.length > DEFAULT_MAX_BYTES) return { error: 'response_too_large' };
  return proxyFailure(res) ?? res;
}

async function fetchWithin(
  input: ConnectorInput,
  url: string,
  headers: Record<string, string>,
  totalTimeoutMs: number | undefined,
): Promise<EgressResponse> {
  const controller = new AbortController();
  const pending = input.egressFetch(url, {
    method: 'GET',
    headers,
    maxBytes: DEFAULT_MAX_BYTES,
    signal: controller.signal,
    ...(totalTimeoutMs === undefined ? {} : { timeoutMs: totalTimeoutMs }),
  });
  pending.catch(() => undefined);
  if (totalTimeoutMs === undefined) return pending;
  const deadline = startDeadline(controller, totalTimeoutMs);
  try {
    return await Promise.race([pending, deadline.promise]);
  } finally {
    deadline.cancel();
  }
}

function startDeadline(
  controller: AbortController,
  ms: number,
): { promise: Promise<never>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new EgressTimeoutError());
    }, ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

export function isFailure(r: EgressResponse | ExpectedFailure): r is ExpectedFailure {
  return 'error' in r;
}

export function headerOf(res: EgressResponse, name: string): string | undefined {
  const v = res.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
