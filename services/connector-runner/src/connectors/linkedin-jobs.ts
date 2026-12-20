import { invalidArgument } from '@magnet/service-kit';
import type { EgressResponse } from '../egress-client.js';
import type { Connector, ConnectorInput } from '../executor.js';
import { getThroughEgress, isFailure } from './egress-util.js';
import { jobViewUrl, parseJobPosting, parseSearchRows } from './linkedin-jobs-html.js';
import { CALLER_MARGIN_MS } from './web-fetch.js';

const LINKEDIN_HOST = 'www.linkedin.com';
const JOB_URL_HOSTS = new Set([LINKEDIN_HOST, 'linkedin.com']);
const SEARCH_URL = `https://${LINKEDIN_HOST}/jobs-guest/jobs/api/seeMoreJobPostings/search`;
const POSTING_URL = `https://${LINKEDIN_HOST}/jobs-guest/jobs/api/jobPosting/`;
const MAX_LIMIT = 25;
const JOB_ID = /^\d+$/;
const JOB_VIEW_PATH = /^\/jobs\/view\/(?:[^/]*-)?(\d+)\/?$/;
const DEFAULT_PROXY_TIMEOUT_MS = 20_000;
const USER_AGENT = 'MagnetBot/1';
const STATUS_OK_MIN = 200;
const STATUS_REDIRECT_MIN = 300;
const STATUS_LINKEDIN_BLOCKED = 999;
const STATUS_TOO_MANY_REQUESTS = 429;
const STATUS_NOT_FOUND = 404;

const STATUS_ERRORS = new Map<number, string>([
  [STATUS_LINKEDIN_BLOCKED, 'linkedin_blocked'],
  [STATUS_TOO_MANY_REQUESTS, 'linkedin_rate_limited'],
  [STATUS_NOT_FOUND, 'linkedin_not_found'],
]);

export interface LinkedinJobsOptions {
  proxyTimeoutMs?: number;
}

interface SearchArgs {
  keywords: string;
  location: string | undefined;
  limit: number;
  start: number;
}

function argsOf(args: unknown): Record<string, unknown> {
  return (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
}

function intArg(value: unknown, name: string, fallback: number): number {
  const v = value ?? fallback;
  if (typeof v !== 'number' || !Number.isFinite(v))
    throw invalidArgument(`${name} must be a number`);
  return Math.floor(v);
}

function parseSearchArgs(args: unknown): SearchArgs {
  const a = argsOf(args);
  if (typeof a.keywords !== 'string' || a.keywords.trim() === '') {
    throw invalidArgument('keywords is required');
  }
  if (a.location !== undefined && typeof a.location !== 'string') {
    throw invalidArgument('location must be a string');
  }
  const limit = Math.min(MAX_LIMIT, Math.max(1, intArg(a.limit, 'limit', MAX_LIMIT)));
  const start = Math.max(0, intArg(a.start, 'start', 0));
  return { keywords: a.keywords, location: a.location, limit, start };
}

function searchUrl(args: SearchArgs): string {
  const params = new URLSearchParams({ keywords: args.keywords });
  if (args.location !== undefined && args.location !== '') params.set('location', args.location);
  params.set('start', String(args.start));
  return `${SEARCH_URL}?${params.toString()}`;
}

export function jobIdOf(jobUrl: string): string {
  if (JOB_ID.test(jobUrl)) return jobUrl;
  let url: URL;
  try {
    url = new URL(jobUrl);
  } catch {
    throw invalidArgument('job_url is malformed');
  }
  if (url.protocol !== 'https:') throw invalidArgument('job_url must be https');
  if (!JOB_URL_HOSTS.has(url.hostname)) throw invalidArgument('job_url must be a linkedin.com URL');
  const id = JOB_VIEW_PATH.exec(url.pathname)?.[1];
  if (id === undefined) throw invalidArgument('job_url must be a /jobs/view/<id> URL');
  return id;
}

function parseReadArgs(args: unknown): string {
  const a = argsOf(args);
  if (typeof a.job_url !== 'string' || a.job_url === '')
    throw invalidArgument('job_url is required');
  return jobIdOf(a.job_url);
}

function statusError(res: EgressResponse): { error: string; status: number } | undefined {
  if (res.status >= STATUS_OK_MIN && res.status < STATUS_REDIRECT_MIN) return undefined;
  return { error: STATUS_ERRORS.get(res.status) ?? 'linkedin_http_error', status: res.status };
}

type Fetch = (input: ConnectorInput, url: string) => Promise<string | object>;

function hostOf(destination: string): string {
  try {
    return new URL(destination).hostname;
  } catch {
    return '';
  }
}

async function search(input: ConnectorInput, fetchHtml: Fetch): Promise<object> {
  if (hostOf(input.destination) !== LINKEDIN_HOST) {
    throw invalidArgument(`destination host must be ${LINKEDIN_HOST}`);
  }
  const args = parseSearchArgs(input.arguments);
  const html = await fetchHtml(input, searchUrl(args));
  if (typeof html !== 'string') return html;
  const rows = parseSearchRows(html).slice(0, args.limit);
  return { keywords: args.keywords, location: args.location ?? '', start: args.start, rows };
}

async function read(input: ConnectorInput, fetchHtml: Fetch): Promise<object> {
  const jobId = parseReadArgs(input.arguments);
  const html = await fetchHtml(input, `${POSTING_URL}${jobId}`);
  if (typeof html !== 'string') return html;
  const posting = parseJobPosting(html);
  if (posting.title === '') return { error: 'linkedin_unparseable', job_id: jobId };
  return { job_id: jobId, url: jobViewUrl(jobId), ...posting };
}

export function createLinkedinJobsConnector(options: LinkedinJobsOptions = {}): Connector {
  const proxyTimeoutMs = options.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const totalTimeoutMs = proxyTimeoutMs + CALLER_MARGIN_MS;
  const fetchHtml: Fetch = async (input, url) => {
    const headers = { accept: 'text/html', 'user-agent': USER_AGENT };
    const res = await getThroughEgress(input, url, headers, totalTimeoutMs, proxyTimeoutMs);
    if (isFailure(res)) return res;
    return statusError(res) ?? res.body.toString('utf8');
  };
  return {
    async execute(input) {
      if (input.action === 'search') return search(input, fetchHtml);
      if (input.action === 'read') return read(input, fetchHtml);
      throw invalidArgument(`unknown action ${input.action}`);
    },
  };
}
