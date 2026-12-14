import { withUserContext } from '@magnet/db';
import { channelOriginSchema } from '@magnet/runtime-contracts';
import type { NotifyRequest } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { resolveDigestItems } from './digest-resolve.js';
import { isThreadArchived } from './thread-archived.js';
import { quietDelayMs } from './workflows/quiet-hours.js';
import type {
  ApprovalPrompt,
  DeliveryActivities,
  DigestRef,
  NotificationRoute,
} from './delivery-types.js';

const HIGH_RISK = new Set(['write_irreversible', 'spend']);
const NOTIFY_TEXT_MAX = 8000;
// Only this user's agent.reply: the id comes from the workflow, so it is not trusted to name any event.
const SELECT_REPLY_TEXT = `SELECT payload->>'text' AS text FROM event_log.event
  WHERE id = $1 AND user_id = $2 AND type = 'agent.reply'`;
const DEFAULT_BATCH_SECS = 60;
const DEFAULT_TIMEZONE = 'UTC';
const SUMMARY_FIELDS = ['kind', 'tool_ref', 'destination'];
const FALLBACK_SUMMARY = 'Action requires approval';

/** Route response of the ChannelLinks service, as far as delivery needs it. */
export interface RouteResponse {
  destination?: { kind: string; externalUserId: string; address: string };
  quietStartMin?: number;
  quietEndMin?: number;
  timezone: string;
  batchWindowSecs: number;
}

/** Dependencies of the delivery activities; absent clients disable delivery. */
export interface DeliveryDeps {
  pool: pg.Pool;
  notify?: (req: NotifyRequest) => Promise<void>;
  channelLinks?: {
    getNotificationRoute(req: { userId: string; agentId: string }): Promise<RouteResponse>;
  };
  signalDigest?: (input: { userId: string; agentId: string; items: DigestRef[] }) => Promise<void>;
}

/** Row of policy.approval as selected for prompts. */
export interface ApprovalRow {
  id: string;
  risk_class: string;
  action: unknown;
  expires_at: Date | string;
  channel_code: string | null;
}

const SELECT_APPROVALS = `SELECT id, risk_class, action, expires_at, channel_code
  FROM policy.approval WHERE id::text = ANY($1::text[]) AND user_id::text = $2`;

function asRecord(action: unknown): Record<string, unknown> {
  let value = action;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function summarize(action: unknown): string {
  const record = asRecord(action);
  const parts = SUMMARY_FIELDS.map((k) => record[k]).filter(
    (v): v is string => typeof v === 'string' && v !== '',
  );
  return parts.length === 0 ? FALLBACK_SUMMARY : parts.join(' · ');
}

/**
 * Build the prompt of an approval row. High-risk approvals (write_irreversible, spend) are marked
 * `webOnly` (channel-gateway then builds the web link from its own WEB_APP_URL) and never carry
 * the channel code; others carry the code.
 * @param row - policy.approval row.
 */
export function toPrompt(row: ApprovalRow): ApprovalPrompt {
  const base = {
    approvalId: row.id,
    riskClass: row.risk_class,
    summary: summarize(row.action),
    expiresAt: new Date(row.expires_at).toISOString(),
  };
  if (HIGH_RISK.has(row.risk_class)) return { ...base, webOnly: true };
  return row.channel_code === null ? base : { ...base, code: row.channel_code };
}

function toRoute(res: RouteResponse): NotificationRoute {
  const identity = res.destination;
  const parsed =
    identity === undefined
      ? undefined
      : channelOriginSchema.safeParse({
          kind: identity.kind,
          externalUserId: identity.externalUserId,
          conversationRef: identity.address,
        });
  return {
    ...(parsed?.success === true ? { destination: parsed.data } : {}),
    ...(res.quietStartMin === undefined ? {} : { quietStartMin: res.quietStartMin }),
    ...(res.quietEndMin === undefined ? {} : { quietEndMin: res.quietEndMin }),
    timezone: res.timezone === '' ? DEFAULT_TIMEZONE : res.timezone,
    batchWindowSecs: res.batchWindowSecs,
  };
}

/**
 * Create the delivery activities. Without a configured gateway/registry they no-op.
 * @param deps - pool and optional notify/ChannelLinks/digest clients.
 */
export function createDeliveryActivities(deps: DeliveryDeps): DeliveryActivities {
  return { ...clientActivities(deps), ...dbActivities(deps) };
}

type DbActivities = Pick<
  DeliveryActivities,
  'loadReplyText' | 'loadApprovalPrompts' | 'resolveDigestItems' | 'threadArchived'
>;
type ClientActivities = Omit<DeliveryActivities, keyof DbActivities>;

function dbActivities(deps: DeliveryDeps): DbActivities {
  return {
    async loadReplyText({ userId, replyEventId, threadId }) {
      // A thread archived while the task ran (/archive, /rewind) gets no more output, and a
      // channel must not be told about it either (#1214). No threadId: a workflow started before
      // this check existed, which is delivered as before.
      if (threadId !== undefined && (await isThreadArchived(deps.pool, userId, threadId))) {
        return null;
      }
      const res = await withUserContext(deps.pool, userId, (c) =>
        c.query<{ text: string | null }>(SELECT_REPLY_TEXT, [replyEventId, userId]),
      );
      return (res.rows[0]?.text ?? '').slice(0, NOTIFY_TEXT_MAX);
    },
    async loadApprovalPrompts({ userId, approvalIds }) {
      const res = await withUserContext(deps.pool, userId, (c) =>
        c.query<ApprovalRow>(SELECT_APPROVALS, [approvalIds, userId]),
      );
      return res.rows.map((row) => toPrompt(row));
    },
    resolveDigestItems: (input) => resolveDigestItems(deps.pool, input),
    threadArchived: ({ userId, threadId }) => isThreadArchived(deps.pool, userId, threadId),
  };
}

function clientActivities(deps: DeliveryDeps): ClientActivities {
  return {
    async deliverNotify(req) {
      if (deps.notify === undefined) return { delivered: false };
      await deps.notify(req);
      return { delivered: true };
    },
    async getNotificationRoute(req) {
      if (deps.channelLinks === undefined) {
        return { timezone: DEFAULT_TIMEZONE, batchWindowSecs: DEFAULT_BATCH_SECS };
      }
      return toRoute(await deps.channelLinks.getNotificationRoute(req));
    },
    computeQuietDelay({ nowMs, window }) {
      return Promise.resolve(quietDelayMs(nowMs, window));
    },
    async enqueueDigest(input) {
      if (deps.signalDigest === undefined) return { delivered: false };
      await deps.signalDigest(input);
      return { delivered: true };
    },
  };
}
