/**
 * Usage report sender (#977 phase 2, slice F2). One attempt, one fixed body, one HTTPS POST. Only
 * `usage-report-loop.ts` calls it, and only when MAGNET_LICENSE_HEARTBEAT_URL is set. Decisions
 * are on #977 (comment 7210282215):
 *
 * - There is no admin switch. A report is sent only when ALL of these hold, checked in this order
 *   and before anything is read or built: a heartbeat URL is set (deploy config only, never from
 *   the database, the UI or a request; there is NO default URL) and is `https://` without
 *   credentials; `NODE_ENV` is `production`; the key state is `valid` or `grace`; the key's
 *   `offline` claim is false.
 * - The privacy notice must be published and the lawyer must have confirmed the basis before any
 *   deploy sets the URL. That is a deploy gate, not something this code can check.
 * - The body is exactly {@link USAGE_REPORT_KEYS}: no emails, names, hostnames, prompts, agent or
 *   repository data and no user ids. A field is added only with a `schema` bump and a docs change.
 * - The response body is never read, parsed or acted on. Redirects are not followed. A failure is
 *   an outcome for the caller to log; it is never retried here and never throws.
 *
 * The schedule, the day claim and the counts reader live in `usage-report-loop.ts` and
 * `usage-report-store.ts` (slice F2b). There is no egress proxy support: a network that needs a
 * proxy cannot report.
 */
import type http from 'node:http';
import https from 'node:https';
import type { LicenseStatus, Logger } from '@magnet/service-kit';

/** Version of the body. Bump it with any change to {@link USAGE_REPORT_KEYS}. */
export const USAGE_REPORT_SCHEMA = 1;

const HTTP_OK_MIN = 200;
const HTTP_OK_END = 300;

/** Timeout for the whole request. */
export const USAGE_REPORT_TIMEOUT_MS = 10_000;

/** The top-level keys of the body, in order. A test compares the built body to this list. */
export const USAGE_REPORT_KEYS = [
  'schema',
  'instance_id',
  'key_id',
  'version',
  'first_started_at',
  'sent_at',
  'accounts',
] as const;

/** The keys of `accounts`, in order. */
export const USAGE_REPORT_ACCOUNT_KEYS = ['total', 'approved', 'active_30d'] as const;

/** Account counts from one database function; integers, never rows. */
export interface AccountCounts {
  total: number;
  approved: number;
  /** Accounts whose `last_seen_at` is within 30 days of the send. */
  active_30d: number;
}

/** The body of the POST. */
export interface UsageReport {
  schema: typeof USAGE_REPORT_SCHEMA;
  instance_id: string;
  key_id: string;
  version: string;
  first_started_at: string;
  sent_at: string;
  accounts: AccountCounts;
}

/** Why nothing was sent. Nothing left the server in any of these. */
export type UsageReportSkip =
  | 'no_url'
  | 'url_not_https'
  | 'not_production'
  | 'key_state'
  | 'offline_key'
  | 'bad_counts'
  | 'count_error'
  | 'already_sent'
  | 'claim_error';

/** Result of {@link sendUsageReport}. `attempted` is true only when a request was made. */
export type UsageReportResult =
  | { attempted: false; reason: UsageReportSkip }
  | {
      attempted: true;
      outcome: 'ok' | 'http_error' | 'timeout' | 'network_error';
      /** HTTP status when the receiver answered. */
      httpStatus?: number;
    };

/** What the HTTP client reports: only the status line. The body is never read. */
export interface PostResult {
  status: number;
}

/** Posts a JSON body and resolves with the status. Rejects with `code: 'ETIMEDOUT'` on timeout. */
export type PostJson = (url: URL, body: string, timeoutMs: number) => Promise<PostResult>;

/** Dependencies of {@link sendUsageReport}. */
export interface UsageReportDeps {
  /** MAGNET_LICENSE_HEARTBEAT_URL as configured. Unset or empty means off. No default. */
  url: string | undefined;
  /** `process.env.NODE_ENV`. */
  nodeEnv: string | undefined;
  /** Status of the key in use, from `computeLicenseStatus`. */
  status: LicenseStatus;
  /** `runtime.instance`. */
  instance: { instanceId: string; firstStartedAt: Date };
  /** MAGNET_VERSION; `unknown` is sent when it is unset. */
  version: string | undefined;
  /** Reads the three counts. Called only after every gate has passed. */
  countAccounts: () => Promise<AccountCounts>;
  /**
   * Claims the day, after the gate and before the counts are read. False means another attempt
   * owns the day (nothing is sent); a rejection means the claim could not be made (nothing is
   * sent). Without it every call sends, as the sender alone did before the scheduler.
   */
  claim?: (() => Promise<boolean>) | undefined;
  /** HTTP client; {@link postJsonOverHttps} in production. */
  post: PostJson;
  /** Clock in epoch milliseconds; defaults to `Date.now`. */
  now?: (() => number) | undefined;
  logger?: Logger | undefined;
}

/**
 * The URL when it may be used: `https:`, a host, no user name or password. Anything else is
 * `undefined`, so a typo never turns into a plaintext send.
 * @param raw - MAGNET_LICENSE_HEARTBEAT_URL.
 */
export function httpsUrlOf(raw: string): URL | undefined {
  try {
    const url = new URL(raw.trim());
    const ok = url.protocol === 'https:' && url.hostname !== '' && !url.username && !url.password;
    return ok ? url : undefined;
  } catch {
    return undefined;
  }
}

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/**
 * Build the body. The only function that makes it, so the page of a later slice can show exactly
 * what would be sent. Returns undefined when the counts are not three non-negative integers or a
 * date cannot be written, so a bad value is never sent.
 * @param input - key id, instance row, version, counts and the send time in epoch milliseconds.
 */
export function buildUsageReport(input: {
  keyId: string;
  instanceId: string;
  firstStartedAt: Date;
  version: string | undefined;
  counts: AccountCounts;
  nowMs: number;
}): UsageReport | undefined {
  const { counts } = input;
  if (!isCount(counts.total) || !isCount(counts.approved) || !isCount(counts.active_30d)) {
    return undefined;
  }
  const first = input.firstStartedAt;
  const sent = new Date(input.nowMs);
  if (Number.isNaN(first.getTime()) || Number.isNaN(sent.getTime())) return undefined;
  return {
    schema: USAGE_REPORT_SCHEMA,
    instance_id: input.instanceId,
    key_id: input.keyId,
    version: input.version ?? 'unknown',
    first_started_at: first.toISOString(),
    sent_at: sent.toISOString(),
    accounts: { total: counts.total, approved: counts.approved, active_30d: counts.active_30d },
  };
}

/**
 * Whether a usage report may leave this server, checked in the order of the module comment.
 * @returns the URL to post to, or the reason nothing is sent.
 */
function gate(deps: UsageReportDeps): { url: URL; keyId: string } | UsageReportSkip {
  if (deps.url === undefined || deps.url.trim() === '') return 'no_url';
  const url = httpsUrlOf(deps.url);
  if (url === undefined) return 'url_not_https';
  if (deps.nodeEnv !== 'production') return 'not_production';
  const { state, claims } = deps.status;
  if ((state !== 'valid' && state !== 'grace') || claims === undefined) return 'key_state';
  if (claims.offline) return 'offline_key';
  return { url, keyId: claims.keyId };
}

/**
 * Take the day's claim when the caller asked for one. A failure is logged with the Postgres error
 * code only and never counts as a network problem: nothing was sent.
 */
async function claimDay(
  deps: UsageReportDeps,
): Promise<'claimed' | 'already_sent' | 'claim_error'> {
  if (deps.claim === undefined) return 'claimed';
  try {
    return (await deps.claim()) ? 'claimed' : 'already_sent';
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    deps.logger?.warn(
      { outcome: 'claim_error', ...(typeof code === 'string' ? { code } : {}) },
      'usage report day not claimed; nothing sent',
    );
    return 'claim_error';
  }
}

/**
 * Build and post the body once the gate has passed.
 * @returns the result, or the skip reason when the counts are unusable.
 */
async function attempt(
  deps: UsageReportDeps,
  opened: { url: URL; keyId: string },
): Promise<UsageReportResult> {
  const counts = await readCounts(deps);
  if (counts === undefined) return { attempted: false, reason: 'count_error' };
  const report = buildUsageReport({
    keyId: opened.keyId,
    instanceId: deps.instance.instanceId,
    firstStartedAt: deps.instance.firstStartedAt,
    version: deps.version,
    counts,
    nowMs: (deps.now ?? Date.now)(),
  });
  if (report === undefined) return { attempted: false, reason: 'bad_counts' };
  const { status } = await deps.post(opened.url, JSON.stringify(report), USAGE_REPORT_TIMEOUT_MS);
  const ok = status >= HTTP_OK_MIN && status < HTTP_OK_END;
  deps.logger?.info(
    { host: opened.url.host, httpStatus: status },
    ok ? 'usage report sent' : 'usage report refused by the receiver',
  );
  return { attempted: true, outcome: ok ? 'ok' : 'http_error', httpStatus: status };
}

/**
 * Read the counts. A failure (a missing grant, the database down) is not a network problem and
 * nothing was sent, so it is logged as such and answered with undefined (#1087 L1). Only the
 * Postgres error code is logged, never the message.
 */
async function readCounts(deps: UsageReportDeps): Promise<AccountCounts | undefined> {
  try {
    return await deps.countAccounts();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    deps.logger?.warn(
      { outcome: 'count_error', ...(typeof code === 'string' ? { code } : {}) },
      'usage report counts not read; nothing sent',
    );
    return undefined;
  }
}

/**
 * Make one attempt. It never throws. Nothing is logged but the outcome, the HTTP status and the
 * receiver's host: not the URL (its query could carry a token), not the body, not the key.
 * @param deps - configuration, key status, instance, counts reader and HTTP client.
 */
export async function sendUsageReport(deps: UsageReportDeps): Promise<UsageReportResult> {
  const opened = gate(deps);
  if (typeof opened === 'string') return { attempted: false, reason: opened };
  const claimed = await claimDay(deps);
  if (claimed !== 'claimed') return { attempted: false, reason: claimed };
  try {
    return await attempt(deps, opened);
  } catch (err) {
    const timeout = (err as { code?: unknown } | null)?.code === 'ETIMEDOUT';
    const outcome = timeout ? 'timeout' : 'network_error';
    deps.logger?.warn({ host: opened.url.host, outcome }, 'usage report not sent');
    return { attempted: true, outcome };
  }
}

/**
 * The HTTP client. HTTPS only (`transport` is a test seam), no redirects (a 3xx is returned as its
 * status and never followed), and the response is never read: the socket is destroyed as soon as
 * the status line arrives.
 * @param transport - `https.request` in production.
 */
export function postJsonOverHttps(transport: typeof https.request = https.request): PostJson {
  return (url, body, timeoutMs) => {
    const req = transport(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    return awaitStatus(req, body, timeoutMs);
  };
}

/** Send `body` on `req` and resolve with the status line, or reject on error or timeout. */
function awaitStatus(
  req: http.ClientRequest,
  body: string,
  timeoutMs: number,
): Promise<PostResult> {
  return new Promise<PostResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error('usage report timed out'), { code: 'ETIMEDOUT' }));
      req.destroy();
    }, timeoutMs);
    req.on('response', (res) => {
      clearTimeout(timer);
      resolve({ status: res.statusCode ?? 0 });
      res.destroy();
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(body);
  });
}
