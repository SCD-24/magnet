import { createHmac } from 'node:crypto';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import type { ChannelOrigin } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { ProviderError, WebhookRejected } from './types.js';
import type { ChannelAdapter, ParsedWebhook, RenderItem, WebhookRequest } from './types.js';
import { MS_PER_SECOND, header, parseForm, safeEqual } from './util.js';

const SECONDS_PER_MINUTE = 60;
const WINDOW_MINUTES = 15;
const WINDOW_SECONDS = WINDOW_MINUTES * SECONDS_PER_MINUTE;
const MAX_SEEN_TOKENS = 5000;
const SMTP_PERMANENT_MIN = 500;
const HTTP_BAD_REQUEST = 400;
const HTTP_BAD_GATEWAY = 502;
const HTTP_TOO_MANY_REQUESTS = 429;
const COMMAND = /^(approve|reject)\s+(\S+)/i;

/** Minimal mail transport (nodemailer-compatible). */
export interface MailTransport {
  sendMail(message: Record<string, unknown>): Promise<unknown>;
}

/** Options of the email adapter. */
export interface EmailOptions {
  signingKey: string;
  smtpUrl: string;
  from: string;
  transport?: MailTransport;
  logger?: Logger;
  now?: () => number;
  /** Capacity of the replay-token cache (default 5000); when full of live tokens verify rejects with 429. */
  maxSeenTokens?: number;
}

const headersSchema = z.array(z.tuple([z.string(), z.string()]));

const refSchema = z.object({
  address: z.string(),
  messageId: z.string().optional(),
  references: z.array(z.string()).optional(),
  subject: z.string().optional(),
});

/**
 * Remove quoted history (> lines, "On … wrote:" onwards) and signature ("-- ").
 * @param text - plain-text body.
 */
export function stripQuotedText(text: string): string {
  const cut = text.search(/^On [\s\S]*?wrote:\s*$/m);
  const head = cut >= 0 ? text.slice(0, cut) : text;
  const kept: string[] = [];
  for (const line of head.split(/\r?\n/)) {
    if (line === '-- ' || line === '--') break;
    if (!line.startsWith('>')) kept.push(line);
  }
  return kept.join('\n').trim();
}

/**
 * Reduce an HTML body to plain text: drop comments, style/script and tags, then
 * decode entities once (`&amp;` last so `&amp;lt;` stays `&lt;`).
 * @param html - HTML body.
 */
function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function lowerKeys(fields: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.toLowerCase(), v]));
}

function fromAddress(from: string): string {
  return (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
}

function dkimSignatures(f: Record<string, string>): string[] {
  let pairs: [string, string][] = [];
  try {
    const parsed = headersSchema.safeParse(JSON.parse(f['message-headers'] ?? '[]'));
    if (parsed.success) pairs = parsed.data;
  } catch {
    // malformed header list: no DKIM domains
  }
  const sigs = pairs.filter(([name]) => name.toLowerCase() === 'dkim-signature').map(([, v]) => v);
  return f['dkim-signature'] === undefined ? sigs : [...sigs, f['dkim-signature']];
}

function dkimDomains(f: Record<string, string>): string[] {
  return dkimSignatures(f)
    .map((sig) => /(?:^|[;\s])d=([^;\s]+)/i.exec(sig)?.[1]?.toLowerCase())
    .filter((d): d is string => d !== undefined);
}

function domainOf(address: string): string {
  return address.includes('@') ? address.slice(address.lastIndexOf('@') + 1) : '';
}

/** Accept only DKIM-signed by (a parent of) the From domain, or SPF-passed for an aligned envelope sender. */
function isAuthenticated(f: Record<string, string>, address: string): boolean {
  const from = domainOf(address);
  if (from === '') return false;
  const pass = (v: string | undefined): boolean => v?.toLowerCase() === 'pass';
  // Mailgun's X-Mailgun-Dkim-Check-Result reports only whether any signature passed, not which
  // one; require every present DKIM-Signature domain to align with From so a valid attacker
  // signature cannot be paired with a forged victim DKIM-Signature header.
  const domains = dkimDomains(f);
  const dkimOk =
    pass(f['x-mailgun-dkim-check-result']) &&
    domains.length > 0 &&
    domains.every((d) => from === d || from.endsWith(`.${d}`));
  const sender = domainOf(fromAddress(f.sender ?? ''));
  const aligned = from === sender || from.endsWith(`.${sender}`) || sender.endsWith(`.${from}`);
  return dkimOk || (pass(f['x-mailgun-spf']) && sender !== '' && aligned);
}

/** Conversation fields of an inbound mail, or null when it has no Message-ID to thread on. */
function conversationOf(
  f: Record<string, string>,
  address: string,
): {
  kind: 'email';
  externalUserId: string;
  conversationKey: string;
  conversationRef: string;
} | null {
  const messageId = f['message-id'];
  const refs = (f.references ?? '').split(/\s+/).filter(Boolean);
  const root = refs[0] ?? f['in-reply-to'] ?? messageId;
  if (root === undefined) return null;
  return {
    kind: 'email',
    externalUserId: address,
    conversationKey: root,
    conversationRef: JSON.stringify({ address, messageId, references: refs, subject: f.subject }),
  };
}

/** Parse an `APPROVE <code>` / `REJECT <code>` command on the first line. */
function commandOf(text: string): { approve: boolean; code: string } | null {
  const [, verb, code] = COMMAND.exec(text.split('\n')[0] ?? '') ?? [];
  if (verb === undefined || code === undefined) return null;
  return { approve: verb.toLowerCase() === 'approve', code };
}

function bodyOf(f: Record<string, string>): string {
  const plain = f['stripped-text'] ?? htmlToText(f['body-html'] ?? f['body-plain'] ?? '');
  return stripQuotedText(plain);
}

/** Mailgun-inbound + SMTP email adapter. */
export class EmailAdapter implements ChannelAdapter {
  readonly kind = 'email';
  private readonly seen = new Map<string, number>();
  private readonly transport: MailTransport;
  private readonly now: () => number;

  constructor(private readonly opts: EmailOptions) {
    this.transport = opts.transport ?? nodemailer.createTransport(opts.smtpUrl);
    this.now = opts.now ?? Date.now;
  }

  private remember(token: string): boolean {
    const nowS = this.now() / MS_PER_SECOND;
    for (const [t, at] of this.seen) {
      if (nowS - at > WINDOW_SECONDS) this.seen.delete(t);
      else break;
    }
    if (this.seen.has(token)) return false;
    if (this.seen.size >= (this.opts.maxSeenTokens ?? MAX_SEEN_TOKENS)) {
      throw new WebhookRejected(HTTP_TOO_MANY_REQUESTS);
    }
    this.seen.set(token, nowS);
    return true;
  }

  /** Verify the Mailgun signature and reject replayed tokens. */
  verify(req: WebhookRequest, raw: Buffer): boolean {
    const f = lowerKeys(parseForm(header(req, 'content-type'), raw));
    const { timestamp, token, signature } = f;
    if (!timestamp || !token || !signature) return false;
    if (!(Math.abs(this.now() / MS_PER_SECOND - Number(timestamp)) <= WINDOW_SECONDS)) return false;
    const expected = createHmac('sha256', this.opts.signingKey)
      .update(timestamp + token)
      .digest('hex');
    return safeEqual(expected, signature) && this.remember(token);
  }

  parse(req: WebhookRequest, raw: Buffer): ParsedWebhook {
    const f = lowerKeys(parseForm(header(req, 'content-type'), raw));
    const address = fromAddress(f.from ?? '');
    if (!address || !isAuthenticated(f, address)) {
      this.opts.logger?.warn(
        { event: 'email.dropped', reason: 'unauthenticated' },
        'dropped email',
      );
      return null;
    }
    const base = conversationOf(f, address);
    if (base === null) return null;
    const text = bodyOf(f);
    const cmd = commandOf(text);
    if (cmd !== null) return { type: 'approval', ...base, ...cmd };
    return {
      type: 'message',
      ...base,
      text,
      display: address,
      address: JSON.stringify({ address }),
    };
  }

  render(items: readonly RenderItem[]): string {
    return items.map(renderItem).join('\n\n---\n\n');
  }

  async send(destination: ChannelOrigin, rendered: unknown): Promise<void> {
    const ref = refSchema.parse(JSON.parse(destination.conversationRef));
    const threading = ref.messageId
      ? { inReplyTo: ref.messageId, references: [...(ref.references ?? []), ref.messageId] }
      : {};
    try {
      await this.transport.sendMail({
        from: this.opts.from,
        to: ref.address,
        subject: ref.subject ? `Re: ${ref.subject.replace(/^re:\s*/i, '')}` : 'Magnet',
        text: String(rendered),
        ...threading,
      });
    } catch (err) {
      const code = (err as { responseCode?: number }).responseCode ?? 0;
      throw new ProviderError(code >= SMTP_PERMANENT_MIN ? HTTP_BAD_REQUEST : HTTP_BAD_GATEWAY);
    }
  }
}

function renderItem(item: RenderItem): string {
  const a = item.approval;
  if (a === undefined) return item.text;
  if (a.webLink !== undefined)
    return `${item.text}\n\nReview and decide in the Web App: ${a.webLink}`;
  return `${item.text}\n\nCode: ${a.code ?? ''}\nReply with "APPROVE ${a.code ?? ''}" or "REJECT ${a.code ?? ''}" on the first line.`;
}

/**
 * Create the email adapter.
 * @param opts - Mailgun key, SMTP settings and injectable transport / clock.
 */
export function createEmailAdapter(opts: EmailOptions): ChannelAdapter {
  return new EmailAdapter(opts);
}
