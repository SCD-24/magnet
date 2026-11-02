import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  AnswerPackageOffer,
  AnswerPackageOfferResult,
  ComputerPackageOffer,
  PACKAGE_NAME_PATTERN,
} from '@magnet/api-contract';
import type { ComputerPackages } from '@magnet/api-contract';
import type { Computer } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import { refuseNonOwner } from './computer.js';
import type { ComputerDeps } from './computer.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of an agent's computer packages (GET); capture 1 is the agent id. */
export const COMPUTER_PACKAGES_PATH = /^\/v1\/agents\/([^/]+)\/computer\/packages$/;
/** Path of an agent's package offer (POST); capture 1 is the agent id, 2 the offer id. */
export const PACKAGE_OFFER_PATH = /^\/v1\/agents\/([^/]+)\/computer\/packages\/offers\/([^/]+)$/;
/** Path of one approved package (DELETE); capture 1 is the agent id, 2 the package name. */
export const PACKAGE_PATH = /^\/v1\/agents\/([^/]+)\/computer\/packages\/([^/]+)$/;

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 16_384;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Regex capture group of the offer id in {@link PACKAGE_OFFER_PATH}. */
const OFFER_GROUP = 2;
/** Regex capture group of the package name in {@link PACKAGE_PATH}. */
const NAME_GROUP = 2;
const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };

type Ids = { userId: string; agentId: string };

/**
 * Whether a request is one of the computer package routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isComputerPackagesRoute(method: string | undefined, path: string): boolean {
  if (COMPUTER_PACKAGES_PATH.test(path)) return method === 'GET';
  if (PACKAGE_OFFER_PATH.test(path)) return method === 'POST';
  return PACKAGE_PATH.test(path) && method === 'DELETE';
}

/** The runtime's offer as the REST contract has it; an unknown status reads as pending. */
function toOffer(o: {
  id: string;
  packages: string[];
  status: string;
  createdAt: string;
  installed: string[];
  failed: { package: string; reason: string }[];
}): ComputerPackageOffer {
  const status = ComputerPackageOffer.shape.status.catch('pending').parse(o.status);
  const failed = o.failed.map((f) => ({ package: f.package, reason: f.reason }));
  return { ...o, status, failed };
}

async function list(computer: Client<typeof Computer>, ids: Ids, res: ServerResponse) {
  const r = await computer.listPackages(ids, RPC);
  const approved = r.approved.map((a) => ({ name: a.name, approvedAt: a.approvedAt }));
  const body: ComputerPackages = {
    approved,
    offer: r.offer === undefined ? null : toOffer(r.offer),
    shared: r.shared,
  };
  sendJson(res, HTTP_OK, body);
}

async function readBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (!(err instanceof BodyTooLargeError)) return undefined;
    sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
    return null;
  }
}

async function answer(
  computer: Client<typeof Computer>,
  ids: Ids,
  offerId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req, res);
  if (raw === null) return;
  const parsed = AnswerPackageOffer.safeParse(raw);
  if (!parsed.success) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'reinstall and forget required');
  }
  const r = await computer.answerOffer({ ...ids, offerId, ...parsed.data }, RPC);
  const status = AnswerPackageOfferResult.shape.status.catch('installing').parse(r.status);
  sendJson(res, HTTP_ACCEPTED, { status });
}

async function forget(
  computer: Client<typeof Computer>,
  userId: string,
  name: string,
  res: ServerResponse,
): Promise<void> {
  if (!PACKAGE_NAME_PATTERN.test(name)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_name', 'invalid package name');
  }
  await computer.forgetPackage({ userId, name }, RPC);
  res.writeHead(HTTP_NO_CONTENT).end();
}

/** Answer a runtime failure: NOT_FOUND, an offer no longer pending, or a bad argument. */
function failPackages(err: unknown, res: ServerResponse): void {
  const code = err instanceof ConnectError ? err.code : undefined;
  if (code === Code.NotFound) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  if (code === Code.FailedPrecondition) {
    return sendError(res, HTTP_CONFLICT, 'offer_not_pending', 'the offer is no longer pending');
  }
  if (code === Code.InvalidArgument) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid package request');
  }
  sendUpstreamError(res, err, 'computer_unavailable');
}

/** Decode a path segment; an undecodable one stays raw and fails the name check. */
function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function run(
  computer: Client<typeof Computer>,
  ids: Ids,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const offer = PACKAGE_OFFER_PATH.exec(path);
  const pkg = PACKAGE_PATH.exec(path);
  if (offer !== null) return answer(computer, ids, decode(offer[OFFER_GROUP] ?? ''), req, res);
  if (pkg !== null) return forget(computer, ids.userId, decode(pkg[NAME_GROUP] ?? ''), res);
  return list(computer, ids, res);
}

/**
 * Handle the computer package routes: `GET .../computer/packages` (approved packages and the open
 * offer), `POST .../packages/offers/:offerId` (answer an offer; 202, 404, 409 `offer_not_pending`,
 * 400 `invalid_body`) and `DELETE .../packages/:name` (forget one; 204, 404, 400). Only the
 * agent's owner is served; anyone else gets the usual 404.
 * @param deps - registry and Computer Runtime clients.
 * @param userId - authenticated caller.
 * @param path - request path.
 * @param req - request (the offer answer reads its body).
 * @param res - response.
 */
export async function handleComputerPackages(
  deps: ComputerDeps,
  userId: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const m =
    COMPUTER_PACKAGES_PATH.exec(path) ?? PACKAGE_OFFER_PATH.exec(path) ?? PACKAGE_PATH.exec(path);
  const agentId = m?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  if (await refuseNonOwner(deps, userId, agentId, res)) return;
  const { computer } = deps;
  if (deps.computerVmsAvailable === false || computer === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'no computer available');
  }
  try {
    await run(computer, { userId, agentId }, path, req, res);
  } catch (err) {
    failPackages(err, res);
  }
}
