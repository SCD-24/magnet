import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { DecisionModels, DecisionProvider, DecisionProviders } from '@magnet/api-contract';
import type { ModelGateway, ProviderConnections } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';

/** Dependencies of the decision-provider and decision-model endpoints. */
export interface DecisionProvidersDeps {
  /** ProviderConnections client; absent when MODEL_GATEWAY_URL is unset (routes answer 503). */
  providerConnections?: Client<typeof ProviderConnections> | undefined;
  /** ModelGateway client; absent when MODEL_GATEWAY_URL is unset (routes answer 503). */
  models?: Client<typeof ModelGateway> | undefined;
}

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 8192;
const MAX_SECRET_LEN = 4096;
const TYPESAFE = 'typesafe';
const OPENROUTER = 'openrouter';
const CODE_SHAPE = /^[a-z][a-z_]{0,63}$/;
const PROVIDERS_PATH = '/v1/decision-providers';
const KEY_PATH = '/v1/decision-providers/typesafe/api-key';
const MODELS_PATH = '/v1/decision-models';

const apiKeyBody = z.object({ apiKey: z.string().min(1).max(MAX_SECRET_LEN) });

/**
 * Whether the request targets a decision-provider or decision-model route.
 * @param method - HTTP method.
 * @param path - URL pathname.
 */
export function isDecisionProvidersRoute(method: string | undefined, path: string): boolean {
  if (path === PROVIDERS_PATH || path === MODELS_PATH) return method === 'GET';
  return path === KEY_PATH && (method === 'PUT' || method === 'DELETE');
}

function fail(res: ServerResponse, err: unknown): void {
  const c = err instanceof ConnectError ? err : undefined;
  if (c?.code === Code.InvalidArgument) {
    const code = CODE_SHAPE.test(c.rawMessage) ? c.rawMessage : 'invalid_request';
    return sendError(res, HTTP_BAD_REQUEST, code, code.replace(/_/g, ' '));
  }
  if (c?.code === Code.Unavailable) {
    return sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway unavailable');
  }
  sendError(res, HTTP_BAD_GATEWAY, 'bad_gateway', 'model gateway error');
}

function unconfigured(res: ServerResponse): void {
  sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway not configured');
}

/** Whether the user's stored connection for `provider` holds an API key (hint never returned). */
function hasKey(conns: { provider: string; hasApiKey: boolean }[], provider: string): boolean {
  return conns.some((c) => c.provider === provider && c.hasApiKey);
}

async function listProviders(
  client: Client<typeof ProviderConnections>,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  const r = await client.listConnections({ userId });
  const body: DecisionProviders = {
    providers: [
      { source: TYPESAFE, connected: hasKey(r.connections, TYPESAFE) },
      { source: OPENROUTER, connected: hasKey(r.connections, OPENROUTER) },
    ],
  };
  sendJson(res, HTTP_OK, DecisionProviders.parse(body));
}

async function putKey(
  client: Client<typeof ProviderConnections>,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = apiKeyBody.safeParse(raw);
  if (!parsed.success) return sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid body');
  await client.putApiKey({ userId, provider: TYPESAFE, apiKey: parsed.data.apiKey });
  sendJson(res, HTTP_OK, DecisionProvider.parse({ source: TYPESAFE, connected: true }));
}

async function deleteKey(
  client: Client<typeof ProviderConnections>,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  await client.deleteConnection({ userId, provider: TYPESAFE });
  res.statusCode = HTTP_NO_CONTENT;
  res.end();
}

async function listModels(
  gateway: Client<typeof ModelGateway>,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  const r = await gateway.listDecisionModels({ userId });
  const models = r.models.map((m) => ({
    source: m.source,
    provider: m.provider,
    model: m.model,
    display_name: m.displayName,
    ...(m.pricing === undefined
      ? {}
      : {
          pricing: {
            input_per_million: m.pricing.inputPerMillion,
            output_per_million: m.pricing.outputPerMillion,
          },
        }),
  }));
  sendJson(res, HTTP_OK, DecisionModels.parse({ models }));
}

async function providersRoute(
  client: Client<typeof ProviderConnections>,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  if (path === PROVIDERS_PATH) return listProviders(client, userId, res);
  if (req.method === 'PUT') return putKey(client, userId, req, res);
  return deleteKey(client, userId, res);
}

/**
 * Handle a decision-provider or decision-model route (already matched with
 * {@link isDecisionProvidersRoute}). The user id is always the authenticated caller.
 * @param deps - ProviderConnections and ModelGateway clients.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - URL pathname.
 * @param res - response.
 */
export async function handleDecisionProviders(
  deps: DecisionProvidersDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const { providerConnections, models } = deps;
  try {
    if (path === MODELS_PATH) {
      if (models === undefined) return unconfigured(res);
      return await listModels(models, userId, res);
    }
    if (providerConnections === undefined) return unconfigured(res);
    await providersRoute(providerConnections, userId, req, path, res);
  } catch (err) {
    fail(res, err);
  }
}
