import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { routineActionRequestSchema, routineActionResponseSchema } from '@magnet/runtime-contracts';
import type { RoutineActionRequest, RoutineActionResponse } from '@magnet/runtime-contracts';

export const ROUTINE_ACTION_PATH = '/v1/routine-actions';
export const ROUTINES_API_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1_048_576;

export interface RoutinesTls {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

export interface RoutinesClientOptions {
  url: string;
  tls: RoutinesTls;
  timeoutMs?: number;
}

export interface RoutinesClient {
  executeAction(req: RoutineActionRequest): Promise<RoutineActionResponse>;
}

export function createRoutinesClient(opts: RoutinesClientOptions): RoutinesClient {
  const url = new URL(ROUTINE_ACTION_PATH, opts.url);
  if (url.protocol !== 'https:') throw new TypeError('ROUTINES_API_URL must be an https:// URL');
  const timeoutMs = opts.timeoutMs ?? ROUTINES_API_TIMEOUT_MS;
  return {
    executeAction: async (req) => {
      const body = JSON.stringify(routineActionRequestSchema.parse(req));
      const text = await postJson(url, opts.tls, timeoutMs, body);
      return routineActionResponseSchema.parse(JSON.parse(text));
    },
  };
}

function postJson(url: URL, tls: RoutinesTls, timeoutMs: number, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...{ cert: tls.cert, key: tls.key, ca: tls.ca },
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        readBody(res).then(resolve, reject);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function readBody(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > MAX_RESPONSE_BYTES) throw new Error('routines API response too large');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}
