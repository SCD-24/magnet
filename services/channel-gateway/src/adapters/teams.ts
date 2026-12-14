import { jwtVerify } from 'jose';
import type { JWTVerifyGetKey } from 'jose';
import { createRemoteJWKSet } from 'jose';
import { z } from 'zod';
import type { ChannelOrigin } from '@magnet/runtime-contracts';
import { ProviderError, WebhookRejected } from './types.js';
import type {
  ChannelAdapter,
  ParsedWebhook,
  RenderApproval,
  RenderItem,
  WebhookRequest,
} from './types.js';
import { DEFAULT_SERVICE_URL_HOSTS, isAllowedServiceUrl, sameServiceUrl } from './teams-url.js';
import { TtlSet } from './ttl-set.js';
import { MS_PER_SECOND } from './util.js';
import type { FetchFn } from './util.js';

const OPENID_CONFIG_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
const ISSUER = 'https://api.botframework.com';
const TOKEN_URL = 'https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token';
const TOKEN_SCOPE = 'https://api.botframework.com/.default';
const CARD_TYPE = 'application/vnd.microsoft.card.adaptive';
const TOKEN_SKEW_SECONDS = 60;
const BEARER = /^Bearer\s+(.+)$/i;
const HTTP_FORBIDDEN = 403;
const HTTP_UNAVAILABLE = 503;
const MS_PER_MINUTE = 60_000;
const DEDUPE_TTL_MINUTES = 60;
const DEDUPE_TTL_MS = DEDUPE_TTL_MINUTES * MS_PER_MINUTE;
const DEDUPE_MAX_EVENTS = 10_000;
const FETCH_TIMEOUT_MS = 10_000;

/** Options of the Teams adapter. */
export interface TeamsOptions {
  appId: string;
  appPassword: string;
  /** Signing keys; defaults to the Bot Framework JWKS. */
  keys?: JWTVerifyGetKey;
  fetchFn?: FetchFn;
  now?: () => number;
  /** Allowed serviceUrl hosts (`*.x` wildcards); defaults to the Bot Framework hosts. */
  serviceUrlHosts?: readonly string[];
}

const serviceUrlSchema = z.object({ serviceUrl: z.string() });

const activitySchema = z.object({
  type: z.string(),
  id: z.string().optional(),
  text: z.string().optional(),
  serviceUrl: z.string(),
  from: z.object({ id: z.string(), name: z.string().optional() }),
  conversation: z.object({ id: z.string(), tenantId: z.string().optional() }),
  channelData: z.object({ tenant: z.object({ id: z.string() }).optional() }).optional(),
  value: z.unknown().optional(),
});

const submitSchema = z.object({
  action: z.enum(['approve', 'reject']),
  approvalId: z.string(),
  code: z.string(),
});

const refSchema = z.object({
  serviceUrl: z.string(),
  conversationId: z.string(),
  replyToId: z.string().optional(),
});

/**
 * Strip <at>..</at> mentions from Teams message text.
 * @param text - raw activity text.
 */
export function stripMentions(text: string): string {
  return text
    .replace(/<at>.*?<\/at>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function approvalActions(a: RenderApproval): object[] {
  if (a.webLink !== undefined)
    return [{ type: 'Action.OpenUrl', title: 'Open in Web App', url: a.webLink }];
  const data = { approvalId: a.approvalId, code: a.code ?? '' };
  return [
    { type: 'Action.Submit', title: 'Approve', data: { action: 'approve', ...data } },
    { type: 'Action.Submit', title: 'Reject', data: { action: 'reject', ...data } },
  ];
}

type Activity = z.infer<typeof activitySchema>;

function baseOf(activity: Activity): {
  kind: 'teams';
  externalUserId: string;
  conversationKey: string;
  conversationRef: string;
} {
  const tenant = activity.conversation.tenantId ?? activity.channelData?.tenant?.id ?? '';
  const ref = {
    serviceUrl: activity.serviceUrl,
    conversationId: activity.conversation.id,
    replyToId: activity.id,
  };
  return {
    kind: 'teams',
    externalUserId: activity.from.id,
    conversationKey: `${tenant}:${activity.conversation.id}`,
    conversationRef: JSON.stringify(ref),
  };
}

function approvalOf(
  base: ReturnType<typeof baseOf>,
  data: z.infer<typeof submitSchema>,
): ParsedWebhook {
  const { action, approvalId, code } = data;
  return { type: 'approval', ...base, approve: action === 'approve', approvalId, code };
}

/** Teams channel adapter (Bot Framework). */
export class TeamsAdapter implements ChannelAdapter {
  readonly kind = 'teams';
  private keys?: JWTVerifyGetKey;
  private token?: { value: string; expiresAt: number };
  private readonly doFetch: FetchFn;
  private readonly now: () => number;
  private readonly hosts: readonly string[];
  private readonly seen: TtlSet;

  constructor(private readonly opts: TeamsOptions) {
    this.hosts = opts.serviceUrlHosts ?? DEFAULT_SERVICE_URL_HOSTS;
    this.keys = opts.keys;
    this.doFetch = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.seen = new TtlSet(DEDUPE_TTL_MS, DEDUPE_MAX_EVENTS, this.now);
  }

  private async resolveKeys(): Promise<JWTVerifyGetKey> {
    if (this.keys !== undefined) return this.keys;
    const res = await this.doFetch(OPENID_CONFIG_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new ProviderError(res.status);
    const config = (await res.json()) as { jwks_uri: string };
    this.keys = createRemoteJWKSet(new URL(config.jwks_uri), {
      timeoutDuration: FETCH_TIMEOUT_MS,
    });
    return this.keys;
  }

  private serviceUrlOk(raw: Buffer, claim: unknown): boolean {
    const { serviceUrl } = serviceUrlSchema.parse(JSON.parse(raw.toString('utf8')));
    if (!isAllowedServiceUrl(serviceUrl, this.hosts)) return false;
    return claim === undefined || (typeof claim === 'string' && sameServiceUrl(claim, serviceUrl));
  }

  async verify(req: WebhookRequest, raw: Buffer): Promise<boolean> {
    const auth = req.headers.authorization;
    const token = auth === undefined ? undefined : BEARER.exec(auth)?.[1];
    if (token === undefined) return false;
    const { payload } = await jwtVerify(token, await this.resolveKeys(), {
      issuer: ISSUER,
      audience: this.opts.appId,
    });
    return this.serviceUrlOk(raw, payload.serviceurl);
  }

  private acceptActivity(id: string | undefined): boolean {
    if (id === undefined || id === '') return true;
    const state = this.seen.status(id);
    if (state === 'seen') return false;
    if (state === 'full') throw new WebhookRejected(HTTP_UNAVAILABLE);
    this.seen.add(id);
    return true;
  }

  parse(_req: WebhookRequest, raw: Buffer): ParsedWebhook {
    const activity = activitySchema.parse(JSON.parse(raw.toString('utf8')));
    if (activity.type !== 'message') return null;
    if (!this.acceptActivity(activity.id)) return null;
    const base = baseOf(activity);
    const submit = submitSchema.safeParse(activity.value);
    if (submit.success) return approvalOf(base, submit.data);
    return {
      type: 'message',
      ...base,
      text: stripMentions(activity.text ?? ''),
      display: activity.from.name ?? activity.from.id,
      address: JSON.stringify({
        serviceUrl: activity.serviceUrl,
        conversationId: activity.conversation.id,
      }),
    };
  }

  render(items: readonly RenderItem[]): object {
    const body = items.map((i) => ({ type: 'TextBlock', text: i.text, wrap: true }));
    const actions = items.flatMap((i) => (i.approval ? approvalActions(i.approval) : []));
    if (actions.length === 0)
      return { type: 'message', text: items.map((i) => i.text).join('\n\n') };
    const content = { type: 'AdaptiveCard', version: '1.4', body, actions };
    return { type: 'message', attachments: [{ contentType: CARD_TYPE, content }] };
  }

  private async accessToken(): Promise<string> {
    const nowS = this.now() / MS_PER_SECOND;
    if (this.token !== undefined && this.token.expiresAt > nowS) return this.token.value;
    const res = await this.doFetch(TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.opts.appId,
        client_secret: this.opts.appPassword,
        scope: TOKEN_SCOPE,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new ProviderError(res.status);
    const data = (await res.json()) as { access_token: string; expires_in: number };
    this.token = {
      value: data.access_token,
      expiresAt: nowS + data.expires_in - TOKEN_SKEW_SECONDS,
    };
    return data.access_token;
  }

  async send(destination: ChannelOrigin, rendered: unknown): Promise<void> {
    const ref = refSchema.parse(JSON.parse(destination.conversationRef));
    if (!isAllowedServiceUrl(ref.serviceUrl, this.hosts)) throw new ProviderError(HTTP_FORBIDDEN);
    const url = `${ref.serviceUrl.replace(/\/$/, '')}/v3/conversations/${encodeURIComponent(ref.conversationId)}/activities`;
    const res = await this.doFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await this.accessToken()}`,
      },
      body: JSON.stringify({ ...(rendered as object), replyToId: ref.replyToId }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new ProviderError(res.status);
  }
}

/**
 * Create the Teams adapter.
 * @param opts - app credentials and injectable keys / fetch / clock.
 */
export function createTeamsAdapter(opts: TeamsOptions): ChannelAdapter {
  return new TeamsAdapter(opts);
}
