import { invalidArgument } from '@magnet/service-kit';
import type { Connector } from '../executor.js';
import type { EgressResponse } from '../egress-client.js';
import { getThroughEgress, headerOf, isFailure } from './egress-util.js';
import { decodeEntities } from './html-text.js';
import { CALLER_MARGIN_MS } from './web-fetch.js';

const STATUS_REDIRECT_MIN = 300;
const STATUS_ERROR_MIN = 400;
/** Mirror of the egress-proxy default upstream budget (EGRESS_UPSTREAM_TIMEOUT_MS). */
const DEFAULT_PROXY_TIMEOUT_MS = 20_000;
const USER_AGENT = 'MagnetBot/1';
const FINAL_URL_HEADER = 'x-magnet-final-url';
const INTERSTITIAL_HOST = 'lnkd.in';
const ANCHOR = /<a\s[^>]*>/gi;
const EXTERNAL_LINK_MARK = /data-tracking-control-name\s*=\s*["']external_url_click["']/i;
const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** Options for {@link createResolveLinkConnector}. */
export interface ResolveLinkOptions {
  /** The egress proxy's upstream budget (its EGRESS_UPSTREAM_TIMEOUT_MS, default 20 s). */
  proxyTimeoutMs?: number;
}

function parseUrl(args: unknown, destination: string): URL {
  const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  if (typeof a.url !== 'string' || a.url === '') throw invalidArgument('url is required');
  if (a.url !== destination) throw invalidArgument('destination must equal arguments.url');
  let parsed: URL;
  try {
    parsed = new URL(a.url);
  } catch {
    throw invalidArgument('url is malformed');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidArgument('url must be http(s)');
  }
  return parsed;
}

function httpHref(raw: string, base: string): string | undefined {
  try {
    const u = new URL(decodeEntities(raw.trim()), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** Target of the interstitial's external-link anchor, or undefined when the page has none. */
function interstitialTarget(html: string, base: string): string | undefined {
  for (const tag of html.match(ANCHOR) ?? []) {
    if (!EXTERNAL_LINK_MARK.test(tag)) continue;
    const m = HREF.exec(tag);
    const raw = m?.slice(1).find((x) => x !== undefined);
    if (raw !== undefined) return httpHref(raw, base);
  }
  return undefined;
}

function redirectResult(res: EgressResponse, url: string): object {
  const location = headerOf(res, 'location');
  if (location === undefined || location === '')
    return { error: 'redirect_without_location', status: res.status };
  const target = httpHref(location, url);
  return target === undefined
    ? { error: 'redirect_target_not_http', status: res.status }
    : { final_url: target, status: res.status };
}

function summarize(res: EgressResponse, url: URL): object {
  if (res.status >= STATUS_REDIRECT_MIN && res.status < STATUS_ERROR_MIN) {
    return redirectResult(res, url.href);
  }
  if (url.hostname.toLowerCase() === INTERSTITIAL_HOST) {
    const target = interstitialTarget(res.body.toString('utf8'), url.href);
    return target === undefined
      ? { error: 'interstitial_target_not_found', status: res.status }
      : { final_url: target, status: res.status };
  }
  const header = headerOf(res, FINAL_URL_HEADER);
  return {
    final_url: header === undefined || header === '' ? url.href : header,
    status: res.status,
  };
}

/**
 * Create the resolve_link connector: one GET of the given URL, never following a redirect itself
 * and never fetching the target. A 3xx yields its Location; the lnkd.in interstitial page yields
 * the link it points at. Only malformed requests throw; other failures are `{error}` results.
 * @returns a connector whose result is `{final_url, status}` or `{error}`.
 */
export function createResolveLinkConnector(options: ResolveLinkOptions = {}): Connector {
  const proxyTimeoutMs = options.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const totalTimeoutMs = proxyTimeoutMs + CALLER_MARGIN_MS;
  return {
    async execute(input) {
      const url = parseUrl(input.arguments, input.destination);
      const headers = { 'user-agent': USER_AGENT };
      const res = await getThroughEgress(input, url.href, headers, totalTimeoutMs, proxyTimeoutMs);
      return isFailure(res) ? res : summarize(res, url);
    },
  };
}
