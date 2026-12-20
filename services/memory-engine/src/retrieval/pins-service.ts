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

export async function deletePin(
  pool: pg.Pool,
  userId: string,
  agentId: string,
  pinId: string,
): Promise<void> {
  const res = await withUserContext(pool, userId, (c) => c.query(DELETE_SQL, [agentId, pinId]));
  if (res.rowCount === 0) throw pinError('pin_not_found');
}

export async function deleteAgentPins(
  pool: pg.Pool,
  userId: string,
  agentId: string,
): Promise<number> {
  const res = await withUserContext(pool, userId, (c) => c.query(DELETE_ALL_SQL, [agentId]));
  return res.rowCount ?? 0;
}

export interface AgentReq {
  userId: string;
  agentId: string;
}

export interface PinReq extends AgentReq {
  pinId: string;
}

export interface SetPinTrustedReq extends PinReq {
  trusted: boolean;
}

export interface CreatePinReq extends AgentReq {
  source:
    | { case: 'path'; value: string }
    | { case: 'text'; value: { title: string; text: string } }
    | { case: undefined; value?: undefined };
}

export interface PinsDeps {
  store: SharedFilesStore | undefined;
  pdf?: PdfExtract;
}

function admitAlways(ctx: HandlerContext, req: AgentReq): void {
  requireCaller(ctx, ADMIN_CALLERS);
  checkId('user_id', req.userId);
  checkId('agent_id', req.agentId);
}

function admit(ctx: HandlerContext, retrieval: RetrievalSettings, req: AgentReq): void {
  requireCaller(ctx, ADMIN_CALLERS);
  if (!retrieval.enabled) throw new ConnectError('retrieval_off', Code.FailedPrecondition);
  admitAlways(ctx, req);
}

function sourceOf(source: CreatePinReq['source']): PinSource {
  if (source.case === 'path') return { path: source.value };
  if (source.case === 'text') return { title: source.value.title, text: source.value.text };
  throw invalidArgument('path or text is required');
}

function pinIdOf(req: PinReq): string {
  checkId('pin_id', req.pinId);
  return req.pinId;
}

function gated<Req extends AgentReq, Res>(
  retrieval: RetrievalSettings,
  run: (req: Req) => Promise<Res>,
): (req: Req, ctx: HandlerContext) => Promise<Res> {
  return async (req, ctx) => {
    admit(ctx, retrieval, req);
    return run(req);
  };
}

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
