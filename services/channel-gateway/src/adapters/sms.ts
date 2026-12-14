import { createHmac } from 'node:crypto';
import type { ChannelOrigin } from '@magnet/runtime-contracts';
import { ProviderError, WebhookRejected } from './types.js';
import type { ChannelAdapter, ParsedWebhook, RenderItem, WebhookRequest } from './types.js';
import { TtlSet } from './ttl-set.js';
import { header, parseForm, safeEqual } from './util.js';
import type { FetchFn } from './util.js';

const MAX_SMS_CHARS = 1600;
const E164 = /^\+[1-9]\d{6,14}$/;
const COMMAND = /^(yes|no)\s+(\S+)/i;
const HTTP_UNAVAILABLE = 503;
const MS_PER_MINUTE = 60_000;
const DEDUPE_TTL_MINUTES = 60;
const DEDUPE_TTL_MS = DEDUPE_TTL_MINUTES * MS_PER_MINUTE;
const DEDUPE_MAX_EVENTS = 10_000;
const FETCH_TIMEOUT_MS = 10_000;

/** Options of the SMS adapter. */
export interface SmsOptions {
  authToken: string;
  accountSid: string;
  from: string;
  publicBaseUrl: string;
  fetchFn?: FetchFn;
  now?: () => number;
}

/**
 * Split text into chunks of at most {@link MAX_SMS_CHARS} characters.
 * @param text - message text.
 * @param size - maximum chunk length.
 */
export function splitSms(text: string, size = MAX_SMS_CHARS): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const point of Array.from(text)) {
    if (current !== '' && current.length + point.length > size) {
      chunks.push(current);
      current = '';
    }
    current += point;
  }
  if (current !== '') chunks.push(current);
  return chunks.length > 0 ? chunks : [''];
}

function signatureFor(opts: SmsOptions, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort()
    .reduce(
      (acc, key) => acc + key + (params[key] ?? ''),
      `${opts.publicBaseUrl.replace(/\/$/, '')}${url}`,
    );
  return createHmac('sha1', opts.authToken).update(data).digest('base64');
}

function renderItem(item: RenderItem): string {
  const a = item.approval;
  if (a === undefined) return item.text;
  if (a.webLink !== undefined) return `${item.text}\nDecide in the Web App: ${a.webLink}`;
  return `${item.text}\nReply YES ${a.code ?? ''} to approve or NO ${a.code ?? ''} to reject.`;
}

function form(req: WebhookRequest, raw: Buffer): Record<string, string> {
  return parseForm(header(req, 'content-type'), raw);
}

function verifySms(opts: SmsOptions, req: WebhookRequest, raw: Buffer): boolean {
  const sig = header(req, 'x-twilio-signature');
  return sig !== undefined && safeEqual(signatureFor(opts, req.url ?? '', form(req, raw)), sig);
}

function acceptSid(sid: string | undefined, seen: TtlSet): boolean {
  if (sid === undefined || sid === '') return true;
  const state = seen.status(sid);
  if (state === 'seen') return false;
  if (state === 'full') throw new WebhookRejected(HTTP_UNAVAILABLE);
  seen.add(sid);
  return true;
}

function parseSms(f: Record<string, string>, seen: TtlSet): ParsedWebhook {
  const from = f.From ?? '';
  if (!E164.test(from)) return null;
  if (!acceptSid(f.MessageSid, seen)) return null;
  const text = (f.Body ?? '').trim();
  const base = {
    kind: 'sms' as const,
    externalUserId: from,
    conversationKey: from,
    conversationRef: from,
  };
  const [, verb, code] = COMMAND.exec(text) ?? [];
  if (verb !== undefined && code !== undefined) {
    return { type: 'approval', ...base, approve: verb.toLowerCase() === 'yes', code };
  }
  return { type: 'message', ...base, text, display: from, address: from };
}

/**
 * Create the SMS (Twilio) adapter.
 * @param opts - Twilio credentials, sender number, public base URL and injectable fetch.
 */
export function createSmsAdapter(opts: SmsOptions): ChannelAdapter {
  const doFetch = opts.fetchFn ?? fetch;
  const seen = new TtlSet(DEDUPE_TTL_MS, DEDUPE_MAX_EVENTS, opts.now ?? Date.now);
  return {
    kind: 'sms',
    verify: (req, raw) => verifySms(opts, req, raw),
    parse: (req, raw) => parseSms(form(req, raw), seen),
    render: (items: readonly RenderItem[]) => items.map(renderItem).join('\n\n'),
    async send(destination: ChannelOrigin, rendered: unknown): Promise<void> {
      for (const chunk of splitSms(String(rendered))) {
        await sendOne(doFetch, opts, destination.conversationRef, chunk);
      }
    },
  };
}

async function sendOne(
  doFetch: FetchFn,
  opts: SmsOptions,
  to: string,
  body: string,
): Promise<void> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${opts.accountSid}/Messages.json`;
  const basic = Buffer.from(`${opts.accountSid}:${opts.authToken}`).toString('base64');
  const res = await doFetch(url, {
    method: 'POST',
    headers: { authorization: `Basic ${basic}` },
    body: new URLSearchParams({ To: to, From: opts.from, Body: body }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new ProviderError(res.status);
}
