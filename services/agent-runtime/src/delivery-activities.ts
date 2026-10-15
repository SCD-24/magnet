import { withUserContext } from '@magnet/db';
import { channelOriginSchema } from '@magnet/runtime-contracts';
import type { NotifyItem, NotifyRequest } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { ApprovalPrompt, DeliveryActivities, NotificationRoute } from './delivery-types.js';

const HIGH_RISK = new Set(['write_irreversible', 'spend']);
const NOTIFY_TEXT_MAX = 8000;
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
  signalDigest?: (input: { userId: string; agentId: string; items: NotifyItem[] }) => Promise<void>;
  webAppUrl?: string;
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
 * Build the prompt of an approval row. High-risk approvals (write_irreversible, spend) carry
 * a web link and never the channel code; others carry the code.
 * @param row - policy.approval row.
 * @param webAppUrl - base URL of the web app.
 */
export function toPrompt(row: ApprovalRow, webAppUrl: string | undefined): ApprovalPrompt {
  const base = {
    approvalId: row.id,
    riskClass: row.risk_class,
    summary: summarize(row.action),
    expiresAt: new Date(row.expires_at).toISOString(),
  };
  if (HIGH_RISK.has(row.risk_class)) {
    const link = `${(webAppUrl ?? '').replace(/\/$/, '')}/?approval=${row.id}`;
    return webAppUrl === undefined ? base : { ...base, webLink: link };
  }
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
 * @param deps - pool, optional notify/ChannelLinks/digest clients and web app URL.
 */
export function createDeliveryActivities(deps: DeliveryDeps): DeliveryActivities {
  return { ...clientActivities(deps), ...dbActivities(deps) };
}

type DbActivities = Pick<DeliveryActivities, 'loadReplyText' | 'loadApprovalPrompts'>;
type ClientActivities = Omit<DeliveryActivities, keyof DbActivities>;

function dbActivities(deps: DeliveryDeps): DbActivities {
  return {
    async loadReplyText({ userId, replyEventId }) {
      const res = await withUserContext(deps.pool, userId, (c) =>
        c.query<{ text: string | null }>(
          "SELECT payload->>'text' AS text FROM event_log.event WHERE id = $1",
          [replyEventId],
        ),
      );
      return (res.rows[0]?.text ?? '').slice(0, NOTIFY_TEXT_MAX);
    },
    async loadApprovalPrompts({ userId, approvalIds }) {
      const res = await withUserContext(deps.pool, userId, (c) =>
        c.query<ApprovalRow>(SELECT_APPROVALS, [approvalIds, userId]),
      );
      return res.rows.map((row) => toPrompt(row, deps.webAppUrl));
    },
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
    async enqueueDigest(input) {
      if (deps.signalDigest === undefined) return { delivered: false };
      await deps.signalDigest(input);
      return { delivered: true };
    },
  };
}
