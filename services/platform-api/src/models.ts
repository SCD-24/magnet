import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { ListModelsResponse } from '@magnet/api-contract';
import { TaskClass } from '@magnet/guard-proto';
import type { ModelGateway } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';

/** Path of the model catalogue endpoint. */
export const MODELS_PATH = '/v1/models';

/** Dependencies of the models endpoint. */
export interface ModelsDeps {
  /** ModelGateway client; absent when MODEL_GATEWAY_URL is unset (route answers 503). */
  models?: Client<typeof ModelGateway> | undefined;
}

/** Task class name as the contract spells it. */
type TaskClassName = ListModelsResponse['models'][number]['default_for'][number];

const HTTP_OK = 200;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;

/**
 * Map task classes to enum names: drops UNSPECIFIED and unknown values, de-duplicates, enum order.
 * @param values - task class enum values.
 * @returns names sorted by enum value.
 */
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

/**
 * Map one gateway model option to its wire shape; optional fields are omitted when unset.
 * @param m - gateway model option.
 * @returns the contract model option.
 */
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

/**
 * List the model catalogue from the ModelGateway.
 * @param deps - ModelGateway client (may be absent).
 * @param userId - authenticated caller whose connected providers filter the catalogue.
 * @param res - response.
 */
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
