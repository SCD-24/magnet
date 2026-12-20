import { withUserContext } from '@magnet/db';
import { originField, originFieldSchema } from '@magnet/runtime-contracts';
import type { RunContext } from '@magnet/runtime-contracts';
import { z } from 'zod';
import type { RuntimeActivityDeps } from './activities.js';
import type { RoomInfo } from './room-routing.js';
import { attributeTurns, markUntrusted, ROOM_TRANSCRIPT_TURNS } from './room-transcript.js';
import type { AgentReplyRow, TranscriptTurn } from './room-transcript.js';

type Deps = Pick<RuntimeActivityDeps, 'pool' | 'agents'>;

export const TITLE_MAX = 80;
export const DESCRIPTION_MAX = 200;

export interface RosterRow {
  id: string;
  handle: string;
  name?: string;
  description?: string;
}

const SELECT_ROOM_REPLIES = `SELECT payload->>'agentId' AS agent_id, payload->>'text' AS text,
    payload->'taint' AS taint, payload->'origin' AS origin
  FROM event_log.event WHERE type = 'agent.reply' AND payload->>'threadId' = $1
    AND payload->>'side' IS DISTINCT FROM 'true'
  ORDER BY id DESC LIMIT $2`;
const REPLIES_PER_TURN = 2;
const ROOM_REPLIES_READ = ROOM_TRANSCRIPT_TURNS * REPLIES_PER_TURN;

const replyTaint = z.array(z.string()).catch([]);

function replyRow(r: {
  agent_id: string;
  text: string;
  taint?: unknown;
  origin?: unknown;
}): AgentReplyRow {
  const taint = r.taint === undefined || r.taint === null ? [] : replyTaint.parse(r.taint);
  return {
    ...{ agentId: r.agent_id, text: r.text },
    ...(taint.length === 0 ? {} : { taint }),
    ...originField(originFieldSchema.parse(r.origin ?? undefined)),
  };
}

async function readRoomReplies(
  deps: Deps,
  userId: string,
  roomId: string,
): Promise<AgentReplyRow[]> {
  try {
    return await withUserContext(deps.pool, userId, async (c) => {
      const res = await c.query<{
        agent_id: string | null;
        text: string | null;
        taint?: unknown;
        origin?: unknown;
      }>(SELECT_ROOM_REPLIES, [roomId, ROOM_REPLIES_READ]);
      return res.rows.flatMap((r) => {
        const { agent_id: agentId, text } = r;
        return agentId === null || text === null
          ? []
          : [replyRow({ ...r, agent_id: agentId, text })];
      });
    });
  } catch {
    return [];
  }
}

export function bareHandle(handle: string): string {
  return handle.replace(/^@+/, '');
}

type RoomMemberView = NonNullable<RunContext['roomMembers']>[number];
type Identity = { handle?: string; name?: string; description?: string };

async function identityOf(
  deps: Deps,
  req: { userId: string; agentId: string },
  page: RosterRow[] | undefined,
): Promise<Identity | undefined> {
  const row = page?.find((a) => a.id === req.agentId);
  if (row !== undefined) return row;
  try {
    return await deps.agents.getAgent(req);
  } catch {
    return undefined;
  }
}

interface RoomMemberEntry {
  id: string;
  view: RoomMemberView;
}

function memberView(
  identity: Identity | undefined,
  mark: { id: string; isSelf: boolean; isLead: boolean },
): RoomMemberView | undefined {
  const handle = bareHandle(identity?.handle ?? '');
  if (identity === undefined || handle === '') return undefined;
  return {
    id: mark.id,
    handle,
    title: (identity.name ?? '').slice(0, TITLE_MAX),
    description: (identity.description ?? '').slice(0, DESCRIPTION_MAX),
    ...(mark.isSelf ? { self: true } : {}),
    ...(mark.isLead ? { lead: true } : {}),
  };
}

async function readRoomMembers(
  deps: Deps,
  req: { userId: string; agentId: string },
  room: RoomInfo,
  ctx: { page: RosterRow[] | undefined; agent: Identity },
): Promise<RoomMemberEntry[]> {
  const entries = await Promise.all(
    room.members.map(async (m): Promise<RoomMemberEntry | undefined> => {
      const isSelf = m.agentId === req.agentId;
      const identity = isSelf
        ? (ctx.page?.find((a) => a.id === m.agentId) ?? ctx.agent)
        : await identityOf(deps, { userId: req.userId, agentId: m.agentId }, ctx.page);
      const view = memberView(identity, {
        id: m.agentId,
        isSelf,
        isLead: m.agentId === room.leadAgentId,
      });
      return view === undefined ? undefined : { id: m.agentId, view };
    }),
  );
  return entries.filter((e): e is RoomMemberEntry => e !== undefined);
}

export async function roomView(
  deps: Deps,
  req: { userId: string; agentId: string; threadId: string },
  room: RoomInfo,
  ctx: { page: RosterRow[] | undefined; agent: Identity; turns: TranscriptTurn[] },
): Promise<Pick<RunContext, 'turns' | 'roomMembers'>> {
  const [members, replies] = await Promise.all([
    readRoomMembers(deps, req, room, ctx),
    readRoomReplies(deps, req.userId, room.id),
  ]);
  const handles = new Map(members.map((m) => [m.id, m.view.handle]));
  const turns = attributeTurns(ctx.turns, replies, handles).map((t) =>
    markUntrusted(t, req.agentId),
  );
  return { turns, roomMembers: members.map((m) => m.view) };
}
