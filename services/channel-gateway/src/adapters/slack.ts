import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import type { ChannelOrigin } from '@magnet/runtime-contracts';
import { ProviderError, WebhookRejected } from './types.js';
import type {
  ApprovalAction,
  ChannelAdapter,
  InboundMessage,
  ParsedWebhook,
  RenderApproval,
  RenderItem,
  WebhookRequest,
} from './types.js';
import { TtlSet } from './ttl-set.js';
import { MS_PER_SECOND, header, safeEqual } from './util.js';
import type { FetchFn } from './util.js';

const SIGNATURE_WINDOW_SECONDS = 300;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAVAILABLE = 503;
const MS_PER_MINUTE = 60_000;
const DEDUPE_TTL_MINUTES = 60;
const DEDUPE_TTL_MS = DEDUPE_TTL_MINUTES * MS_PER_MINUTE;
const DEDUPE_MAX_EVENTS = 10_000;
const FETCH_TIMEOUT_MS = 10_000;
/** User-authored subtypes that still carry plain text. */
const TEXT_SUBTYPES: readonly string[] = ['file_share', 'thread_broadcast'];
const POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';

/** Options of the Slack adapter. */
export interface SlackOptions {
  signingSecret: string;
  botToken: string;
  fetchFn?: FetchFn;
  now?: () => number;
}

const eventBodySchema = z.object({
  type: z.string(),
  event_id: z.string().optional(),
  challenge: z.string().optional(),
  team_id: z.string().optional(),
  event: z
    .object({
      type: z.string(),
      user: z.string().optional(),
      text: z.string().optional(),
      channel: z.string().optional(),
      channel_type: z.string().optional(),
      ts: z.string().optional(),
      thread_ts: z.string().optional(),
      bot_id: z.string().optional(),
      subtype: z.string().optional(),
    })
    .optional(),
});

const interactionSchema = z.object({
  type: z.literal('block_actions'),
  trigger_id: z.string().optional(),
  user: z.object({ id: z.string() }),
  team: z.object({ id: z.string() }).optional(),
  channel: z.object({ id: z.string() }),
  message: z.object({ ts: z.string().optional(), thread_ts: z.string().optional() }).optional(),
  actions: z.array(z.object({ action_id: z.string(), value: z.string().optional() })).min(1),
});

const actionValueSchema = z.object({ approvalId: z.string(), code: z.string() });

/**
 * Normalise Slack markup: drop user mentions, <url|text> → text, <url> → url.
 * @param text - raw Slack message text.
 */
export function normaliseSlackText(text: string): string {
  return text
    .replace(/<@[UW][A-Z0-9]+(?:\|[^>]*)?>/g, '')
    .replace(/<([^>|]+)\|([^>]+)>/g, '$2')
    .replace(/<([^>]+)>/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseEvent(body: z.infer<typeof eventBodySchema>): InboundMessage | null {
  const ev = body.event;
  if (ev?.user === undefined || ev.channel === undefined || ev.ts === undefined) return null;
  if (ev.bot_id !== undefined) return null;
  if (ev.subtype !== undefined && !TEXT_SUBTYPES.includes(ev.subtype)) return null;
  const isDm = ev.type === 'message' && ev.channel_type === 'im';
  if (!isDm && ev.type !== 'app_mention') return null;
  const thread = ev.thread_ts ?? ev.ts;
  return {
    type: 'message',
    kind: 'slack',
    externalUserId: ev.user,
    conversationKey: `${body.team_id ?? ''}:${ev.channel}:${thread}`,
    conversationRef: `${ev.channel}:${thread}`,
    text: normaliseSlackText(ev.text ?? ''),
    display: ev.user,
    address: ev.channel,
  };
}

function parseInteraction(form: string): ApprovalAction | null {
  const payload = new URLSearchParams(form).get('payload');
  if (payload === null) return null;
  const parsed = interactionSchema.safeParse(JSON.parse(payload));
  if (!parsed.success) return null;
  const [action] = parsed.data.actions;
  if (action === undefined || !['approve', 'reject'].includes(action.action_id)) return null;
  const value = actionValueSchema.safeParse(JSON.parse(action.value ?? '{}'));
  if (!value.success) return null;
  const { user, channel, message, team } = parsed.data;
  const thread = message?.thread_ts ?? message?.ts ?? '';
  return {
    type: 'approval',
    kind: 'slack',
    externalUserId: user.id,
    conversationKey: `${team?.id ?? ''}:${channel.id}:${thread}`,
    conversationRef: thread ? `${channel.id}:${thread}` : channel.id,
    approve: action.action_id === 'approve',
    code: value.data.code,
    approvalId: value.data.approvalId,
  };
}

function button(label: string, actionId: string, value: object): object {
  return {
    type: 'button',
    action_id: actionId,
    text: { type: 'plain_text', text: label },
    value: JSON.stringify(value),
  };
}

function approvalBlock(approval: RenderApproval): object {
  if (approval.webLink !== undefined) {
    const open = {
      type: 'button',
      text: { type: 'plain_text', text: 'Open in Web App' },
      url: approval.webLink,
    };
    return { type: 'actions', elements: [open] };
  }
  const value = { approvalId: approval.approvalId, code: approval.code ?? '' };
  return {
    type: 'actions',
    elements: [button('Approve', 'approve', value), button('Reject', 'reject', value)],
  };
}

function itemBlocks(item: RenderItem): object[] {
  const blocks: object[] = [{ type: 'section', text: { type: 'mrkdwn', text: item.text } }];
  if (item.approval !== undefined) blocks.push(approvalBlock(item.approval));
  return blocks;
}

function verifySignature(secret: string, nowMs: number, req: WebhookRequest, raw: Buffer): boolean {
  const ts = header(req, 'x-slack-request-timestamp');
  const sig = header(req, 'x-slack-signature');
  if (ts === undefined || sig === undefined) return false;
  const age = Math.abs(nowMs / MS_PER_SECOND - Number(ts));
  if (!(age <= SIGNATURE_WINDOW_SECONDS)) return false;
  const hmac = createHmac('sha256', secret).update(`v0:${ts}:`).update(raw);
  return safeEqual(`v0=${hmac.digest('hex')}`, sig);
}

/** Dedupe a parsed webhook by key: seen keys are acked (null); a full set fails closed with 503. */
function claimDedupe(key: string, seen: TtlSet): boolean {
  const state = seen.status(key);
  if (state === 'seen') return false;
  if (state === 'full') throw new WebhookRejected(HTTP_UNAVAILABLE);
  seen.add(key);
  return true;
}

function acceptInteraction(text: string, seen: TtlSet): ApprovalAction | null {
  const parsed = parseInteraction(text);
  if (parsed === null) return null;
  const payload = new URLSearchParams(text).get('payload') ?? text;
  const data = interactionSchema.safeParse(JSON.parse(payload));
  const id = data.success && data.data.trigger_id ? data.data.trigger_id : undefined;
  const key = `ix:${id ?? createHash('sha256').update(payload).digest('hex')}`;
  return claimDedupe(key, seen) ? parsed : null;
}

/** Dedupe by event id only: seen ids are acked (null); a full set fails closed with 503. */
function acceptEvent(body: z.infer<typeof eventBodySchema>, seen: TtlSet): InboundMessage | null {
  const parsed = parseEvent(body);
  const id = body.event_id;
  if (parsed === null || id === undefined) return parsed;
  return claimDedupe(id, seen) ? parsed : null;
}

function parseWebhook(req: WebhookRequest, raw: Buffer, seen: TtlSet): ParsedWebhook {
  const text = raw.toString('utf8');
  if (header(req, 'content-type')?.includes('application/x-www-form-urlencoded') === true) {
    return acceptInteraction(text, seen);
  }
  const body = eventBodySchema.parse(JSON.parse(text));
  if (body.type === 'url_verification') {
    return { type: 'challenge', body: { challenge: body.challenge ?? '' } };
  }
  if (body.type !== 'event_callback') return null;
  return acceptEvent(body, seen);
}

async function postMessage(
  doFetch: FetchFn,
  token: string,
  destination: ChannelOrigin,
  rendered: unknown,
): Promise<void> {
  const [channel, threadTs] = destination.conversationRef.split(':');
  const res = await doFetch(POST_MESSAGE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...(rendered as object), channel, thread_ts: threadTs }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new ProviderError(res.status);
  const answer = (await res.json()) as { ok?: boolean };
  if (answer.ok !== true) throw new ProviderError(HTTP_BAD_REQUEST);
}

/**
 * Create the Slack adapter (Events API + interactivity + chat.postMessage).
 * @param opts - secrets and injectable fetch / clock.
 */
export function createSlackAdapter(opts: SlackOptions): ChannelAdapter {
  const doFetch = opts.fetchFn ?? fetch;
  const now = opts.now ?? Date.now;
  const seen = new TtlSet(DEDUPE_TTL_MS, DEDUPE_MAX_EVENTS, now);
  return {
    kind: 'slack',
    verify: (req, raw) => verifySignature(opts.signingSecret, now(), req, raw),
    parse: (req, raw) => parseWebhook(req, raw, seen),
    render(items: readonly RenderItem[]): object {
      const blocks = items.flatMap((item, i) =>
        i === 0 ? itemBlocks(item) : [{ type: 'divider' }, ...itemBlocks(item)],
      );
      return { text: items.map((i) => i.text).join('\n\n'), blocks };
    },
    send: (destination, rendered) => postMessage(doFetch, opts.botToken, destination, rendered),
  };
}
