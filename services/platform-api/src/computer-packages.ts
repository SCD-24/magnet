import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  AnswerPackageOffer,
  AnswerPackageOfferResult,
  ComputerPackageOffer,
  PACKAGE_NAME_PATTERN,
  PutPackageSettings,
} from '@magnet/api-contract';
import type { ComputerPackages, PackageSettings } from '@magnet/api-contract';
import type { Computer } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { refuseNonOwner } from './computer.js';
import type { ComputerDeps } from './computer.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody } from './validation.js';

/** Path of an agent's computer packages (GET); capture 1 is the agent id. */
export const COMPUTER_PACKAGES_PATH = /^\/v1\/agents\/([^/]+)\/computer\/packages$/;
/** Path of an agent's package offer (POST); capture 1 is the agent id, 2 the offer id. */
export const PACKAGE_OFFER_PATH = /^\/v1\/agents\/([^/]+)\/computer\/packages\/offers\/([^/]+)$/;
/** Path of one approved package (DELETE); capture 1 is the agent id, 2 the package name. */
export const PACKAGE_PATH = /^\/v1\/agents\/([^/]+)\/computer\/packages\/([^/]+)$/;
/** Path of the per-user package settings (PUT); capture 1 is the agent id. */
export const PACKAGE_SETTINGS_PATH = /^\/v1\/agents\/([^/]+)\/computer\/package-settings$/;

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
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
  if (PACKAGE_SETTINGS_PATH.test(path)) return method === 'PUT';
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

/** The runtime's install source as the REST contract names it: a local `.deb` is `local`, all else `apt`. */
function sourceOf(source: string): 'apt' | 'local' {
  return source === 'deb' ? 'local' : 'apt';
}

type RuntimePackages = Awaited<ReturnType<Client<typeof Computer>['listPackages']>>;

/**
 * Answer 200 with the runtime's package list as the REST contract has it.
 * @param res - response.
 * @param r - the runtime's ListPackages answer.
 */
export function sendPackages(res: ServerResponse, r: RuntimePackages): void {
  const approved = r.approved.map((a) => ({
    name: a.name,
    approvedAt: a.approvedAt,
    source: sourceOf(a.source),
  }));
  const body: ComputerPackages = {
    approved,
    offer: r.offer === undefined ? null : toOffer(r.offer),
    shared: r.shared,
    autoReinstall: r.autoReinstall,
  };
  sendJson(res, HTTP_OK, body);
}

async function list(computer: Client<typeof Computer>, ids: Ids, res: ServerResponse) {
  sendPackages(res, await computer.listPackages(ids, RPC));
}

/**
 * Validate an offer answer, send it through `call` and answer 202 with the runtime's status.
 * @param req - request carrying the JSON body.
 * @param res - response; receives the 202, 400 or 413.
 * @param call - sends the validated answer to the runtime.
 */
export async function answerWith(
  req: IncomingMessage,
  res: ServerResponse,
  call: (input: AnswerPackageOffer) => Promise<{ status: string }>,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = AnswerPackageOffer.safeParse(raw);
  if (!parsed.success) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'reinstall and forget required');
  }
  const r = await call(parsed.data);
  const status = AnswerPackageOfferResult.shape.status.catch('installing').parse(r.status);
  sendJson(res, HTTP_ACCEPTED, { status });
}

/**
 * Handle a package-settings PUT: save the per-user auto-reinstall switch and answer it.
 * @param computer - Computer Runtime client.
 * @param userId - authenticated caller.
 * @param req - request carrying the JSON body.
 * @param res - response.
 */
export async function saveSettings(
  computer: Client<typeof Computer>,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const input = parseBody(PutPackageSettings, raw, res);
  if (input === undefined) return;
  const r = await computer.setPackageSettings({ userId, autoReinstall: input.autoReinstall }, RPC);
  const body: PackageSettings = { autoReinstall: r.autoReinstall };
  sendJson(res, HTTP_OK, body);
}

/**
 * Forget one approved package of the user; 204, or 400 `invalid_name` for a bad name.
 * @param computer - Computer Runtime client.
 * @param userId - authenticated caller.
 * @param name - decoded package name from the path.
 * @param res - response.
 */
export async function forget(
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

/**
 * Answer a runtime failure: NOT_FOUND, an offer no longer pending, or a bad argument.
 * @param err - what the package RPC threw.
 * @param res - response.
 */
export function failPackages(err: unknown, res: ServerResponse): void {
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

/** The agent id captured by whichever package route matches `path`; empty when none does. */
function agentIdOf(path: string): string {
  const m =
    COMPUTER_PACKAGES_PATH.exec(path) ??
    PACKAGE_OFFER_PATH.exec(path) ??
    PACKAGE_SETTINGS_PATH.exec(path) ??
    PACKAGE_PATH.exec(path);
  return m?.[1] ?? '';
}

/**
 * Decode a path segment; an undecodable one stays raw and fails the name check.
 * @param segment - raw path segment.
 */
export function decode(segment: string): string {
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
  if (PACKAGE_SETTINGS_PATH.test(path)) return saveSettings(computer, ids.userId, req, res);
  if (offer !== null) {
    const offerId = decode(offer[OFFER_GROUP] ?? '');
    return answerWith(req, res, (input) =>
      computer.answerOffer({ ...ids, offerId, ...input }, RPC),
    );
  }
  if (pkg !== null) return forget(computer, ids.userId, decode(pkg[NAME_GROUP] ?? ''), res);
  return list(computer, ids, res);
}

/**
 * Handle the computer package routes: `GET .../computer/packages` (approved packages and the open
 * offer), `POST .../packages/offers/:offerId` (answer an offer; 202, 404, 409 `offer_not_pending`,
 * 400 `invalid_body`) and `DELETE .../packages/:name` (forget one; 204, 404, 400) and
 * `PUT .../computer/package-settings` (set the per-user auto-reinstall switch; 200, 400
 * `invalid_body`). Only the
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
  const agentId = agentIdOf(path);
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
