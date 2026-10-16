import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import type { ModelGateway } from '@magnet/guard-proto';
import { sendJson } from '@magnet/service-kit';

/** Path of the model catalogue endpoint. */
export const MODELS_PATH = '/v1/models';

/** Dependencies of the models endpoint. */
export interface ModelsDeps {
  /** ModelGateway client; absent when MODEL_GATEWAY_URL is unset (route answers 503). */
  models?: Client<typeof ModelGateway> | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;

/**
 * Map task classes to enum names: drops UNSPECIFIED and unknown values, de-duplicates, enum order.
 * @param values - task class enum values.
 * @returns names sorted by enum value.
 */
function taskClassNames(values: readonly TaskClass[]): string[] {
  const known = new Set<TaskClass>();
  for (const value of values) {
    if (value !== TaskClass.UNSPECIFIED && TaskClass[value] !== undefined) known.add(value);
  }
  return [...known].sort((a, b) => a - b).map((value) => TaskClass[value] as string);
}

function fail(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError && err.code === Code.Unavailable) {
    return sendJson(res, HTTP_UNAVAILABLE, {
      code: 'unavailable',
      message: 'model gateway unavailable',
    });
  }
  sendJson(res, HTTP_BAD_GATEWAY, { code: 'bad_gateway', message: 'model gateway error' });
}

/**
 * List the model catalogue from the ModelGateway.
 * @param deps - ModelGateway client (may be absent).
 * @param res - response.
 */
export async function listModels(deps: ModelsDeps, res: ServerResponse): Promise<void> {
  if (deps.models === undefined) {
    return sendJson(res, HTTP_UNAVAILABLE, {
      code: 'unavailable',
      message: 'model gateway not configured',
    });
  }
  try {
    const r = await deps.models.listModels({});
    const models = r.models.map((m) => ({
      provider: m.provider,
      model: m.model,
      display_name: m.displayName,
      default_for: taskClassNames(m.defaultFor),
    }));
    sendJson(res, HTTP_OK, { models });
  } catch (err) {
    fail(res, err);
  }
}
