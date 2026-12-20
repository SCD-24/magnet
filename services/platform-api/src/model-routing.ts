import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ModelRouting, ModelTier, PutModelRouting } from '@magnet/api-contract';
import type { ModelDecider, ModelTierChoice, ModelTierStatus } from '@magnet/api-contract';
import type { ModelGateway } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { readRouting, writeRouting } from './model-routing-store.js';
import type { StoredRouting } from './model-routing-store.js';

export const MODEL_ROUTING_PATH = '/v1/me/model-routing';

export interface ModelRoutingDeps {
  pool: pg.Pool;
  models?: Client<typeof ModelGateway> | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 8192;

type Gateway = Client<typeof ModelGateway>;
interface Offered {
  provider: string;
  model: string;
}

export function isModelRoutingRoute(method: string | undefined, path: string): boolean {
  return path === MODEL_ROUTING_PATH && (method === 'GET' || method === 'PUT');
}

function tierStatus(choice: ModelTierChoice, offered: Offered[]): ModelTierStatus {
  if (offered.some((o) => o.provider === choice.provider && o.model === choice.model)) return 'ok';
  return offered.some((o) => o.provider === choice.provider)
    ? 'model_unavailable'
    : 'provider_disconnected';
}

type Deciders = (Offered & { source: string })[];

function deciderOffered(d: ModelDecider, offered: Deciders): boolean {
  return offered.some(
    (o) =>
      o.source === d.source &&
      (d.provider === undefined || o.provider === d.provider) &&
      (d.model === undefined || o.model === d.model),
  );
}

function deciderStatus(d: ModelDecider, deciders: Deciders): ModelTierStatus {
  if (deciderOffered(d, deciders)) return 'ok';
  return deciders.some((o) => o.source === d.source)
    ? 'model_unavailable'
    : 'provider_disconnected';
}

function withStatus(stored: StoredRouting, offered: Offered[], deciders: Deciders): ModelRouting {
  const tiers: Record<string, unknown> = {};
  for (const tier of ModelTier.options) {
    const choice = stored.tiers[tier];
    if (choice !== undefined) tiers[tier] = { ...choice, status: tierStatus(choice, offered) };
  }
  const decider =
    stored.decider === null
      ? null
      : { ...stored.decider, status: deciderStatus(stored.decider, deciders) };
  return ModelRouting.parse({ ...stored, tiers, decider });
}

async function invalidChoice(
  gateway: Gateway,
  userId: string,
  body: PutModelRouting,
): Promise<string | null> {
  const [catalogue, deciders] = await Promise.all([
    gateway.listModels({ userId }),
    gateway.listDecisionModels({ userId }),
  ]);
  for (const choice of Object.values(body.tiers)) {
    if (tierStatus(choice, catalogue.models) !== 'ok') return 'tier_not_available';
  }
  if (body.decider !== null && !deciderOffered(body.decider, deciders.models)) {
    return 'decider_not_available';
  }
  return null;
}

function fail(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError && err.code === Code.Unavailable) {
    return sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway unavailable');
  }
  sendError(res, HTTP_BAD_GATEWAY, 'bad_gateway', 'model gateway error');
}

async function getRouting(
  deps: ModelRoutingDeps & { models: Gateway },
  userId: string,
  res: ServerResponse,
): Promise<void> {
  const stored = await readRouting(deps.pool, userId);
  const [catalogue, deciders] = await Promise.all([
    deps.models.listModels({ userId }),
    deps.models.listDecisionModels({ userId }),
  ]);
  sendJson(res, HTTP_OK, withStatus(stored, catalogue.models, deciders.models));
}

async function putRouting(
  deps: ModelRoutingDeps & { models: Gateway },
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = PutModelRouting.safeParse(raw);
  if (!parsed.success) return sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid body');
  const body = parsed.data;
  const bad = await invalidChoice(deps.models, userId, body);
  if (bad !== null) return sendError(res, HTTP_BAD_REQUEST, bad, bad.replace(/_/g, ' '));
  const version = await writeRouting(deps.pool, userId, body, body.expected_version);
  if (version === null) {
    return sendError(res, HTTP_CONFLICT, 'version_conflict', 'model routing changed; reload');
  }
  await getRouting(deps, userId, res);
}

export function dispatchModelRouting(
  deps: ModelRoutingDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isModelRoutingRoute(req.method, path)) return null;
  const { models } = deps;
  if (models === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway not configured');
    return Promise.resolve();
  }
  const args = { ...deps, models };
  const run =
    req.method === 'PUT' ? putRouting(args, userId, req, res) : getRouting(args, userId, res);
  return run.catch((err: unknown) => {
    if (!(err instanceof ConnectError)) throw err;
    fail(res, err);
  });
}
