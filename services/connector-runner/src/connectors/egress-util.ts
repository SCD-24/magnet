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
/** Clock slack when judging whether an aborted transfer ran for the proxy's whole budget. */
const ABORT_CLOCK_SLACK_MS = 50;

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
 * GET through egress, turning expected failures (egress refusals, the caller's own timeout,
 * an aborted transfer, oversized body) into `{error}` values. An aborted transfer cannot say why
 * it broke: when it ran for at least the proxy's budget (`proxyTimeoutMs`, less clock slack) the
 * proxy ended the body at that budget and it is reported as `upstream_timeout`; otherwise (or
 * when no budget is given) it was a real upstream reset, reported as `upstream_aborted`. A site's
 * own 403 is not a refusal: only a JSON body with a string `reason` is. Other transport failures
 * throw Unavailable `egress_unavailable`.
 * @param input - connector input.
 * @param url - absolute URL to request.
 * @param headers - request headers.
 * @param totalTimeoutMs - optional total deadline for the whole fetch including body reading; on
 *   expiry the transfer is aborted and `{error: 'timeout'}` is returned (only the caller's own
 *   deadline yields `timeout`). It is also handed to egressFetch as its idle cutoff, so the
 *   client's own default idle timer cannot fire before the proxy's reason arrives.
 * @param proxyTimeoutMs - optional egress-proxy upstream budget, used to tell a proxy-budget
 *   abort (`upstream_timeout`) from another aborted transfer (`upstream_aborted`).
 * @returns the response, or an expected failure.
 */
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
    // The caller's own deadline is a plain timeout. A transfer that broke without it was either
    // ended by the proxy at its upstream budget (which can no longer send a reason once headers
    // are out) or reset upstream; only the elapsed time tells them apart.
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
    // The caller's deadline is the only client-side cutoff (egressFetch would otherwise apply its
    // own, shorter idle timeout and beat the proxy's reason).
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

/** Rejects with {@link EgressTimeoutError} (aborting `controller`) after `ms`. */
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
