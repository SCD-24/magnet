import {
  CreatePin,
  PIN_MAX_CHARS_TOTAL,
  PIN_MAX_DOCS,
  PIN_TITLE_MAX,
  PatchPin,
  PutRetrieval,
  type AgentPin,
  type AgentPins,
  type EmbeddingSetting,
  type RetrievalStatus,
} from '@magnet/api-contract/retrieval';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z, type ZodType } from 'zod';
import { FIXED_TIME, fixtureId } from './ids.js';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_CREATED,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';

const RETRIEVAL_PATH = '/v1/me/retrieval';
const PINS_PATH = /^\/v1\/agents\/([^/]+)\/pins$/;
const PIN_PATH = /^\/v1\/agents\/([^/]+)\/pins\/([^/]+)(\/refresh)?$/;
const CONTROL_PATH = '/__mock/knowledge';
/** The deployment's embedding model, as the status names it. */
const DEPLOYMENT_MODEL = 'mock-embedding-model';
const ControlBody = z.object({ on: z.boolean() });

interface State {
  /** False in the default state: every knowledge route answers 404 not_found. */
  on: boolean;
  setting: EmbeddingSetting;
  /** Pins per agent id, oldest first. */
  pins: Map<string, AgentPin[]>;
  /** Sequence number of the next pin id, so a deleted id is never reused. */
  nextPin: number;
}

function initial(): State {
  return { on: false, setting: { embeddings: 'off', version: 0 }, pins: new Map(), nextPin: 1 };
}

let state = initial();

/**
 * Switches the knowledge routes on with a fresh state (keyword search only, no pins), or off.
 * @param on - true to serve the routes; false for a deployment with the feature off.
 */
export function setKnowledge(on: boolean): void {
  state = { ...initial(), on };
}

/** Forgets the setting and the pins and switches the feature off, as POST /__mock/reset does. */
export function resetKnowledge(): void {
  state = initial();
}

/** The body validated against `schema`, or undefined when it is not JSON or does not match. */
async function parse<T>(req: IncomingMessage, schema: ZodType<T>): Promise<T | undefined> {
  try {
    const parsed = schema.safeParse(JSON.parse(await readBody(req)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function invalidBody(res: ServerResponse): void {
  sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
}

function unknownPin(res: ServerResponse): void {
  sendJson(res, STATUS_NOT_FOUND, { code: 'pin_not_found' });
}

/** The model a setting embeds with: the deployment's, the user's own, or none (keyword only). */
function effectiveModel({ embeddings, model }: EmbeddingSetting): string | null {
  if (embeddings === 'default') return DEPLOYMENT_MODEL;
  if (embeddings === 'custom') return model ?? null;
  return null;
}

/** The status as GET /v1/me/retrieval answers it; nothing is indexed, pending or embedded. */
function statusBody(): RetrievalStatus {
  const { setting } = state;
  return {
    embedding: setting,
    deploymentModel: DEPLOYMENT_MODEL,
    effectiveModel: effectiveModel(setting),
    indexed: { memory: 0, history: 0, files: 0, skills: 0 },
    pending: 0,
    embedded: 0,
  };
}

/** Replaces the setting at the stored version (else 409 version_conflict); answers the status. */
async function putSetting(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await parse(req, PutRetrieval);
  if (!body) return invalidBody(res);
  if (body.version !== state.setting.version) {
    return sendJson(res, STATUS_CONFLICT, { code: 'version_conflict' });
  }
  state.setting = { ...body.setting, version: body.version + 1 };
  sendJson(res, STATUS_OK, statusBody());
}

function pinsOf(agentId: string): AgentPin[] {
  return state.pins.get(agentId) ?? [];
}

function findPin(agentId: string, pinId: string): AgentPin | undefined {
  return pinsOf(agentId).find((pin) => pin.id === pinId);
}

function listBody(agentId: string): AgentPins {
  const pins = pinsOf(agentId);
  const usedChars = pins.reduce((sum, pin) => sum + pin.chars, 0);
  return { pins, usedChars, maxChars: PIN_MAX_CHARS_TOTAL };
}

/** The pin a create body makes: a shared file's path (no text is held) or a typed text. */
function newPin(id: string, body: CreatePin): AgentPin {
  const base = { id, trusted: false, changed: false, pinnedAt: FIXED_TIME };
  if ('path' in body) {
    const name = body.path.split('/').pop() ?? body.path;
    return { ...base, title: name.slice(0, PIN_TITLE_MAX), sourcePath: body.path, chars: 0 };
  }
  return { ...base, title: body.title, sourcePath: null, chars: body.text.length };
}

/** Adds a pin: 409 pin_limit at the most pins, 409 pin_too_large past the total; 201 AgentPin. */
async function createPin(req: IncomingMessage, res: ServerResponse, agentId: string) {
  const body = await parse(req, CreatePin);
  if (!body) return invalidBody(res);
  const list = pinsOf(agentId);
  if (list.length >= PIN_MAX_DOCS) return sendJson(res, STATUS_CONFLICT, { code: 'pin_limit' });
  const pin = newPin(fixtureId('pin', state.nextPin), body);
  if (listBody(agentId).usedChars + pin.chars > PIN_MAX_CHARS_TOTAL) {
    return sendJson(res, STATUS_CONFLICT, { code: 'pin_too_large' });
  }
  state.nextPin += 1;
  state.pins.set(agentId, [...list, pin]);
  sendJson(res, STATUS_CREATED, pin);
}

async function patchPin(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  pinId: string,
): Promise<void> {
  const body = await parse(req, PatchPin);
  if (!body) return invalidBody(res);
  const pin = findPin(agentId, pinId);
  if (!pin) return unknownPin(res);
  pin.trusted = body.trusted;
  sendJson(res, STATUS_OK, pin);
}

/** Answers a refresh with the pin as it is: the mock holds no source text to re-read. */
function refreshPin(res: ServerResponse, agentId: string, pinId: string): void {
  const pin = findPin(agentId, pinId);
  if (pin) sendJson(res, STATUS_OK, pin);
  else unknownPin(res);
}

function deletePin(res: ServerResponse, agentId: string, pinId: string): void {
  if (!findPin(agentId, pinId)) return unknownPin(res);
  state.pins.set(
    agentId,
    pinsOf(agentId).filter((pin) => pin.id !== pinId),
  );
  res.writeHead(STATUS_NO_CONTENT).end();
}

/** Serves GET /v1/me/retrieval and PUT of the setting; false for another method. */
function retrievalRoute(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method === 'GET') sendJson(res, STATUS_OK, statusBody());
  else if (req.method === 'PUT') void putSetting(req, res);
  else return false;
  return true;
}

/** Serves GET and POST of an agent's pins; false for another method. */
function pinsRoute(req: IncomingMessage, res: ServerResponse, agentId: string): boolean {
  if (req.method === 'GET') sendJson(res, STATUS_OK, listBody(agentId));
  else if (req.method === 'POST') void createPin(req, res, agentId);
  else return false;
  return true;
}

/** Serves PATCH and DELETE of one pin, and POST of its refresh; false for another method. */
function pinRoute(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  pinId: string,
  refresh: boolean,
): boolean {
  if (refresh) {
    if (req.method !== 'POST') return false;
    refreshPin(res, agentId, pinId);
    return true;
  }
  if (req.method === 'PATCH') void patchPin(req, res, agentId, pinId);
  else if (req.method === 'DELETE') deletePin(res, agentId, pinId);
  else return false;
  return true;
}

/** Serves the knowledge route that matches the path and method; false when none does. */
function answer(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (pathname === RETRIEVAL_PATH) return retrievalRoute(req, res);
  const pins = PINS_PATH.exec(pathname);
  if (pins) return pinsRoute(req, res, decodeURIComponent(pins[1] as string));
  const pin = PIN_PATH.exec(pathname);
  if (!pin) return false;
  const [, agent, id, refresh] = pin;
  const agentId = decodeURIComponent(agent as string);
  const pinId = decodeURIComponent(id as string);
  return pinRoute(req, res, agentId, pinId, refresh !== undefined);
}

function belongs(pathname: string): boolean {
  return pathname === RETRIEVAL_PATH || PINS_PATH.test(pathname) || PIN_PATH.test(pathname);
}

/**
 * Serves the knowledge API: GET and PUT /v1/me/retrieval (the status and the versioned embedding
 * setting), GET and POST /v1/agents/:id/pins, PATCH and DELETE .../pins/:pinId and POST
 * .../pins/:pinId/refresh. While the feature is off, every one of them answers 404 not_found.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the knowledge API.
 */
export const handleKnowledge: Handler = (req, res, url) => {
  if (!belongs(url.pathname)) return false;
  // Feature off, or a method the route does not take: 404 not_found.
  if (!state.on || !answer(req, res, url.pathname)) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  }
  return true;
};

async function control(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await parse(req, ControlBody);
  if (!body) return invalidBody(res);
  setKnowledge(body.on);
  res.writeHead(STATUS_NO_CONTENT).end();
}

/**
 * Test-only route: POST /__mock/knowledge with { on: boolean } switches the knowledge routes on
 * (keyword search only, no pins) or off (see setKnowledge). Answers 204.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the control.
 */
export const handleKnowledgeControl: Handler = (req, res, url) => {
  if (url.pathname !== CONTROL_PATH || req.method !== 'POST') return false;
  void control(req, res);
  return true;
};
