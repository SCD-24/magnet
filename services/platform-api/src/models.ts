import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { ListModelsResponse } from '@magnet/api-contract';
import type { ListEmbeddingModelsResponse } from '@magnet/api-contract/retrieval';
import { TaskClass } from '@magnet/guard-proto';
import type { ModelGateway } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';

export const MODELS_PATH = '/v1/models';
export const EMBEDDING_MODELS_PATH = '/v1/embedding-models';

export interface ModelsDeps {
  models?: Client<typeof ModelGateway> | undefined;
}

type TaskClassName = ListModelsResponse['models'][number]['default_for'][number];

const HTTP_OK = 200;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;

function taskClassNames(values: readonly TaskClass[]): TaskClassName[] {
  const known = new Set<TaskClass>();
  for (const value of values) {
    if (value !== TaskClass.UNSPECIFIED && TaskClass[value] !== undefined) known.add(value);
  }
  return [...known].sort((a, b) => a - b).map((value) => TaskClass[value] as TaskClassName);
}

type WireModel = ListModelsResponse['models'][number];
type GatewayModel = Awaited<
  ReturnType<Client<typeof ModelGateway>['listModels']>
>['models'][number];

function toWireModel(m: GatewayModel): WireModel {
  const pricing = m.pricing && {
    input_per_million: m.pricing.inputPerMillion,
    output_per_million: m.pricing.outputPerMillion,
  };
  return {
    provider: m.provider,
    model: m.model,
    display_name: m.displayName,
    default_for: taskClassNames(m.defaultFor),
    supports_effort: m.supportsEffort,
    ...(m.contextLength > 0 ? { context_length: m.contextLength } : {}),
    ...(pricing ? { pricing } : {}),
  };
}

function fail(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError && err.code === Code.Unavailable) {
    return sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway unavailable');
  }
  sendError(res, HTTP_BAD_GATEWAY, 'bad_gateway', 'model gateway error');
}

export async function listModels(
  deps: ModelsDeps,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  if (deps.models === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway not configured');
  }
  try {
    const r = await deps.models.listModels({ userId });
    const models = r.models.map(toWireModel);
    const body: ListModelsResponse = { models, ...(r.degraded === true ? { degraded: true } : {}) };
    sendJson(res, HTTP_OK, body);
  } catch (err) {
    fail(res, err);
  }
}

type WireEmbeddingModel = ListEmbeddingModelsResponse['models'][number];
type GatewayEmbeddingModel = Awaited<
  ReturnType<Client<typeof ModelGateway>['listEmbeddingModels']>
>['models'][number];

function toWireEmbeddingModel(m: GatewayEmbeddingModel): WireEmbeddingModel {
  const pricing = m.pricing && {
    input_per_million: m.pricing.inputPerMillion,
    output_per_million: m.pricing.outputPerMillion,
  };
  return {
    provider: m.provider,
    model: m.model,
    display_name: m.displayName,
    ...(m.contextLength > 0 ? { context_length: m.contextLength } : {}),
    ...(pricing ? { pricing } : {}),
  };
}

export async function listEmbeddingModels(
  deps: ModelsDeps,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  if (deps.models === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway not configured');
  }
  try {
    const r = await deps.models.listEmbeddingModels({ userId });
    const models = r.models.map(toWireEmbeddingModel);
    const body: ListEmbeddingModelsResponse = {
      models,
      ...(r.degraded === true ? { degraded: true } : {}),
    };
    sendJson(res, HTTP_OK, body);
  } catch (err) {
    fail(res, err);
  }
}
