import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { PrChoice } from '@magnet/guard-proto';
import type { PolicyGuard } from '@magnet/guard-proto';
import { PutPrApprovalBody } from '@magnet/api-contract/plan-view';
import type { PrApprovalSettings } from '@magnet/api-contract/plan-view';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { failure } from './gate-settings.js';

/** Dependencies of the pull-request approval route. */
export interface PrApprovalDeps {
  /** Policy Guard client; absent in dev, the route then answers 502. */
  guard?: Client<typeof PolicyGuard> | undefined;
  /** NATIVE_DEVELOPMENT: off answers 404. */
  nativeDevelopment?: boolean | undefined;
}

type Guard = Client<typeof PolicyGuard>;
type SetRequest = Parameters<Guard['setPrApproval']>[0];

const PR_APPROVAL_PATH = '/v1/gate/pr-approval';
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
const HTTP_BAD_GATEWAY = 502;
const MAX_BODY_BYTES = 1024;

function say(res: ServerResponse, status: number, code: string): void {
  sendError(res, status, code, code.replace(/_/g, ' '));
}

/** The settings as the web app reads them: anything not chosen, or not valid for a step, is null. */
function settingsOf(r: { openPr: PrChoice; mergePr: PrChoice }): PrApprovalSettings {
  const open = { [PrChoice.ASK]: 'ask', [PrChoice.AUTO]: 'auto' } as Record<number, 'ask' | 'auto'>;
  return { open_pr: open[r.openPr] ?? null, merge_pr: r.mergePr === PrChoice.ASK ? 'ask' : null };
}

/** The guard request for a body: null clears a choice, a value sets it, a missing key leaves it. */
function requestOf(userOidcToken: string, body: PutPrApprovalBody): SetRequest {
  const choice = (v: 'ask' | 'auto'): PrChoice => (v === 'auto' ? PrChoice.AUTO : PrChoice.ASK);
  const { open_pr: open, merge_pr: merge } = body;
  return {
    userOidcToken,
    clearOpenPr: open === null,
    clearMergePr: merge === null,
    ...(typeof open === 'string' ? { openPr: choice(open) } : {}),
    ...(typeof merge === 'string' ? { mergePr: choice(merge) } : {}),
  };
}

/** The body parsed; undefined after answering 413 or 422. */
async function bodyOf(req: IncomingMessage, res: ServerResponse) {
  let raw: unknown;
  try {
    raw = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      say(res, HTTP_TOO_LARGE, 'body_too_large');
      return undefined;
    }
  }
  const parsed = PutPrApprovalBody.safeParse(raw);
  if (parsed.success) return parsed.data;
  say(res, HTTP_UNPROCESSABLE, 'invalid_body');
  return undefined;
}

async function answer(res: ServerResponse, call: () => Promise<PrApprovalSettings>): Promise<void> {
  try {
    sendJson(res, HTTP_OK, await call());
  } catch (err) {
    const [status, code] = failure(err);
    say(res, status, code);
  }
}

async function put(guard: Guard, token: string, req: IncomingMessage, res: ServerResponse) {
  const body = await bodyOf(req, res);
  if (body === undefined) return;
  return answer(res, async () => settingsOf(await guard.setPrApproval(requestOf(token, body))));
}

/**
 * Whether a request is the pull-request approval route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isPrApprovalRoute(method: string | undefined, path: string): boolean {
  return path === PR_APPROVAL_PATH && (method === 'GET' || method === 'PUT');
}

/**
 * Route `GET|PUT /v1/gate/pr-approval`: the caller's pull-request approval settings, relayed to the
 * Guard with the caller's bearer token. A PUT key set to null clears it; `auto` needs a step-up,
 * which the Guard answers and this relays as 403 `step_up_required`. 404 `not_found` unless
 * NATIVE_DEVELOPMENT is on.
 * @param deps - guard and the NATIVE_DEVELOPMENT flag.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not this route.
 */
export function dispatchPrApproval(
  deps: PrApprovalDeps,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isPrApprovalRoute(req.method, path)) return null;
  if (deps.nativeDevelopment !== true) {
    say(res, HTTP_NOT_FOUND, 'not_found');
    return Promise.resolve();
  }
  const { guard } = deps;
  if (guard === undefined) {
    say(res, HTTP_BAD_GATEWAY, 'guard_unavailable');
    return Promise.resolve();
  }
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (req.method === 'PUT') return put(guard, token, req, res);
  return answer(res, async () => settingsOf(await guard.getPrApproval({ userOidcToken: token })));
}
