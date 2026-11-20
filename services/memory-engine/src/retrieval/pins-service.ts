/**
 * The pin handlers of KnowledgeAdmin: list, create, trust, refresh and remove the documents a user
 * pins to an agent, and the writes that read no file (trust and remove). platform-api is the only
 * caller. While retrieval is off every handler answers FailedPrecondition `retrieval_off`, except
 * DeleteAgentPins, which always works so that removing an agent removes its pins.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { SharedFilesStore } from '@magnet/db';
import { withUserContext } from '@magnet/db';
import { invalidArgument, requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import { ADMIN_CALLERS } from '../admin.js';
import { checkId } from '../brain-lookup.js';
import type { RetrievalSettings } from '../config.js';
import { createPin, listPins, pinError, pinOf, refreshPin } from './pins.js';
import type { PdfExtract, PinMsg, PinsMsg, PinSource } from './pins.js';

const TRUST_SQL = `UPDATE memory.agent_pin SET trusted = $3
  WHERE agent_id = $1 AND id::text = $2::text`;
const DELETE_SQL = 'DELETE FROM memory.agent_pin WHERE agent_id = $1 AND id::text = $2::text';
const DELETE_ALL_SQL = 'DELETE FROM memory.agent_pin WHERE agent_id = $1';

/**
 * Mark a pin trusted (the user vouches for its text) or untrusted.
 * @param pool - pg pool; the write runs in withUserContext(userId).
 * @param userId - the user.
 * @param agentId - the agent.
 * @param pinId - the pin.
 * @param trusted - the new value.
 * @returns the pin.
 * @throws ConnectError pin_not_found when the pin is not one of the agent's.
 */
export async function setPinTrusted(
  pool: pg.Pool,
  userId: string,
  agentId: string,
  pinId: string,
  trusted: boolean,
): Promise<PinMsg> {
  return withUserContext(pool, userId, async (c) => {
    const res = await c.query(TRUST_SQL, [agentId, pinId, trusted]);
    if (res.rowCount === 0) throw pinError('pin_not_found');
    return pinOf(c, agentId, pinId);
  });
}

/**
 * Remove one pin of the agent.
 * @param pool - pg pool; the delete runs in withUserContext(userId).
 * @param userId - the user.
 * @param agentId - the agent.
 * @param pinId - the pin.
 * @throws ConnectError pin_not_found when the pin is not one of the agent's.
 */
export async function deletePin(
  pool: pg.Pool,
  userId: string,
  agentId: string,
  pinId: string,
): Promise<void> {
  const res = await withUserContext(pool, userId, (c) => c.query(DELETE_SQL, [agentId, pinId]));
  if (res.rowCount === 0) throw pinError('pin_not_found');
}

/**
 * Remove every pin of the agent.
 * @param pool - pg pool; the delete runs in withUserContext(userId).
 * @param userId - the user.
 * @param agentId - the agent.
 * @returns how many pins were removed.
 */
export async function deleteAgentPins(
  pool: pg.Pool,
  userId: string,
  agentId: string,
): Promise<number> {
  const res = await withUserContext(pool, userId, (c) => c.query(DELETE_ALL_SQL, [agentId]));
  return res.rowCount ?? 0;
}

/** The fields of platform.v1.ListPinsRequest and DeleteAgentPinsRequest. */
export interface AgentReq {
  userId: string;
  agentId: string;
}

/** The fields of platform.v1.RefreshPinRequest and DeletePinRequest. */
export interface PinReq extends AgentReq {
  pinId: string;
}

/** The fields of platform.v1.SetPinTrustedRequest. */
export interface SetPinTrustedReq extends PinReq {
  trusted: boolean;
}

/** The fields of platform.v1.CreatePinRequest; `source` is its oneof. */
export interface CreatePinReq extends AgentReq {
  source:
    | { case: 'path'; value: string }
    | { case: 'text'; value: { title: string; text: string } }
    | { case: undefined; value?: undefined };
}

/** What the pin handlers read files with. */
export interface PinsDeps {
  /** The object store of shared files; undefined when none is configured. */
  store: SharedFilesStore | undefined;
  /** The PDF extractor; pdfText when unset. */
  pdf?: PdfExtract;
}

/**
 * Admits platform-api only, then checks the user and agent ids.
 * @param ctx - handler context.
 * @param req - the request's user and agent.
 */
function admitAlways(ctx: HandlerContext, req: AgentReq): void {
  requireCaller(ctx, ADMIN_CALLERS);
  checkId('user_id', req.userId);
  checkId('agent_id', req.agentId);
}

/**
 * Admits platform-api only, refuses while retrieval is off, then checks the ids.
 * @param ctx - handler context.
 * @param retrieval - the retrieval view of the configuration.
 * @param req - the request's user and agent.
 */
function admit(ctx: HandlerContext, retrieval: RetrievalSettings, req: AgentReq): void {
  requireCaller(ctx, ADMIN_CALLERS);
  if (!retrieval.enabled) throw new ConnectError('retrieval_off', Code.FailedPrecondition);
  admitAlways(ctx, req);
}

/**
 * The pin source of a CreatePinRequest.
 * @param source - the request's oneof.
 * @returns the source.
 * @throws ConnectError InvalidArgument when neither a path nor a text is set.
 */
function sourceOf(source: CreatePinReq['source']): PinSource {
  if (source.case === 'path') return { path: source.value };
  if (source.case === 'text') return { title: source.value.title, text: source.value.text };
  throw invalidArgument('path or text is required');
}

/**
 * The pin id of a request, checked to be a ULID.
 * @param req - the request.
 * @returns the pin id.
 */
function pinIdOf(req: PinReq): string {
  checkId('pin_id', req.pinId);
  return req.pinId;
}

/**
 * A handler that admits the request (caller, flag, ids) before it runs `run`.
 * @param retrieval - the retrieval view of the configuration.
 * @param run - the work of the handler.
 * @returns the handler.
 */
function gated<Req extends AgentReq, Res>(
  retrieval: RetrievalSettings,
  run: (req: Req) => Promise<Res>,
): (req: Req, ctx: HandlerContext) => Promise<Res> {
  return async (req, ctx) => {
    admit(ctx, retrieval, req);
    return run(req);
  };
}

/**
 * Build the pin handlers of KnowledgeAdmin (RLS-scoped per user, platform-api callers only;
 * FailedPrecondition `retrieval_off` while the flag is off, except deleteAgentPins).
 * @param pool - pg pool used for all queries.
 * @param retrieval - the retrieval view of the configuration.
 * @param deps - the object store and the PDF extractor.
 * @returns the six handler implementations.
 */
export function pinsHandlers(pool: pg.Pool, retrieval: RetrievalSettings, deps: PinsDeps) {
  return {
    listPins: gated(retrieval, (r: AgentReq): Promise<PinsMsg> =>
      withUserContext(pool, r.userId, (c) => listPins(c, r.agentId)),
    ),
    createPin: gated(retrieval, (r: CreatePinReq): Promise<PinMsg> =>
      createPin(pool, deps.store, r.userId, r.agentId, sourceOf(r.source), deps.pdf),
    ),
    setPinTrusted: gated(retrieval, (r: SetPinTrustedReq): Promise<PinMsg> =>
      setPinTrusted(pool, r.userId, r.agentId, pinIdOf(r), r.trusted),
    ),
    refreshPin: gated(retrieval, (r: PinReq): Promise<PinMsg> =>
      refreshPin(pool, deps.store, r.userId, r.agentId, pinIdOf(r), deps.pdf),
    ),
    deletePin: gated(retrieval, async (r: PinReq) => {
      await deletePin(pool, r.userId, r.agentId, pinIdOf(r));
      return {};
    }),
    async deleteAgentPins(req: AgentReq, ctx: HandlerContext): Promise<Record<string, never>> {
      admitAlways(ctx, req);
      await deleteAgentPins(pool, req.userId, req.agentId);
      return {};
    },
  };
}
