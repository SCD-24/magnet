/**
 * Client of platform-api's internal listener for agent routine mutations. The worker may not write
 * scheduling.routine itself: it sends each ALLOWed mutation over mTLS (identity: agent-worker) and
 * platform-api re-verifies the Guard's stored decision before it changes anything.
 */
import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { routineActionRequestSchema, routineActionResponseSchema } from '@magnet/runtime-contracts';
import type { RoutineActionRequest, RoutineActionResponse } from '@magnet/runtime-contracts';

/** Path of the routine mutation endpoint on ROUTINES_API_URL. */
export const ROUTINE_ACTION_PATH = '/v1/routine-actions';
/** Deadline of one routine mutation request, connect to last response byte. */
export const ROUTINES_API_TIMEOUT_MS = 10_000;
/** Largest response body read; a longer one is a failed request. */
const MAX_RESPONSE_BYTES = 1_048_576;

/** mTLS material for the platform-api connection (identity: agent-worker). */
export interface RoutinesTls {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

/** Options for {@link createRoutinesClient}. */
export interface RoutinesClientOptions {
  /** ROUTINES_API_URL; must be https. */
  url: string;
  tls: RoutinesTls;
  /** Deadline per request; absent = {@link ROUTINES_API_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Sends routine mutations to platform-api. */
export interface RoutinesClient {
  /**
   * POST one mutation. Resolves with the listener's answer on any HTTP status; rejects on a
   * network error, a timeout or a body that is not a valid answer.
   */
  executeAction(req: RoutineActionRequest): Promise<RoutineActionResponse>;
}

/**
 * Create the platform-api routines client.
 * @param opts - URL, client certificate and optional deadline.
 * @returns the client.
 * @throws TypeError when the URL is not https.
 */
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
