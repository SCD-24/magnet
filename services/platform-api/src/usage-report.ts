import type http from 'node:http';
import https from 'node:https';
import type { LicenseStatus, Logger } from '@magnet/service-kit';

export const USAGE_REPORT_SCHEMA = 1;

const HTTP_OK_MIN = 200;
const HTTP_OK_END = 300;

export const USAGE_REPORT_TIMEOUT_MS = 10_000;

export const USAGE_REPORT_KEYS = [
  'schema',
  'instance_id',
  'key_id',
  'version',
  'first_started_at',
  'sent_at',
  'accounts',
] as const;

export const USAGE_REPORT_ACCOUNT_KEYS = ['total', 'approved', 'active_30d'] as const;

export interface AccountCounts {
  total: number;
  approved: number;
  active_30d: number;
}

export interface UsageReport {
  schema: typeof USAGE_REPORT_SCHEMA;
  instance_id: string;
  key_id: string;
  version: string;
  first_started_at: string;
  sent_at: string;
  accounts: AccountCounts;
}

export type UsageReportSkip =
  | 'no_url'
  | 'url_not_https'
  | 'not_production'
  | 'key_state'
  | 'bad_counts'
  | 'count_error'
  | 'already_sent'
  | 'claim_error';

export type UsageReportResult =
  | { attempted: false; reason: UsageReportSkip }
  | {
      attempted: true;
      outcome: 'ok' | 'http_error' | 'timeout' | 'network_error';
      httpStatus?: number;
    };

export interface PostResult {
  status: number;
}

export type PostJson = (url: URL, body: string, timeoutMs: number) => Promise<PostResult>;

export interface UsageReportDeps {
  url: string | undefined;
  nodeEnv: string | undefined;
  status: LicenseStatus;
  instance: { instanceId: string; firstStartedAt: Date };
  version: string | undefined;
  countAccounts: () => Promise<AccountCounts>;
  claim?: (() => Promise<boolean>) | undefined;
  post: PostJson;
  now?: (() => number) | undefined;
  logger?: Logger | undefined;
}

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

function gate(deps: UsageReportDeps): { url: URL; keyId: string } | UsageReportSkip {
  if (deps.url === undefined || deps.url.trim() === '') return 'no_url';
  const url = httpsUrlOf(deps.url);
  if (url === undefined) return 'url_not_https';
  if (deps.nodeEnv !== 'production') return 'not_production';
  const { state, lease } = deps.status;
  if (state !== 'active' || lease === undefined) return 'key_state';
  return { url, keyId: lease.keyId };
}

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

export function postJsonOverHttps(transport: typeof https.request = https.request): PostJson {
  return (url, body, timeoutMs) => {
    const req = transport(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    return awaitStatus(req, body, timeoutMs);
  };
}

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
