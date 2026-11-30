import type { ThreadItem } from '../../api';
import { formatHandle } from '../handle';
import { openLatest } from '../historyPages';
import { attempt, roomCommand } from './roomCommandSupport';
import { ROOM_ARCHIVED_TITLE } from './roomPauseCommand';
import type { RoomCommandContext } from './types';

const TYPE_DROPPED = 'agent.message.dropped';
const TYPE_RESUMED = 'room.pause_resumed';

/** The correlation id an event of this thread carries, when it has the wanted type. */
function pauseId(item: ThreadItem, type: string, threadId: string): string | undefined {
  if (!('payload' in item) || item.type !== type) return undefined;
  const { threadId: own, correlationId } = item.payload;
  if (own !== threadId || typeof correlationId !== 'string') return undefined;
  return correlationId || undefined;
}

/** The newest hop_limit pause (the only resumable loop-guard kind) with no resume after it. */
function openPause(items: readonly ThreadItem[], threadId: string): string | undefined {
  const resumed = new Set(items.map((item) => pauseId(item, TYPE_RESUMED, threadId)));
  const paused = items
    .filter((item) => 'payload' in item && item.payload['reason'] === 'hop_limit')
    .map((item) => pauseId(item, TYPE_DROPPED, threadId));
  return paused.reverse().find((id) => id !== undefined && !resumed.has(id));
}

/** The pause to resume: the user pause in force (room detail), else the newest open hop_limit one. */
async function pauseToResume(ctx: RoomCommandContext): Promise<string | undefined> {
  const { api, threadId } = ctx;
  const detail = await api.getRoom(ctx.room.id);
  if (detail.active_pause) return detail.active_pause.correlationId;
  const latest = await openLatest({ api, threadId, isActive: () => true });
  return openPause(latest?.shown ?? [], threadId);
}

function resumedNotice(ctx: RoomCommandContext, skippedIds: readonly string[]) {
  const items = skippedIds.map((id) => {
    const agent = ctx.agents.find((candidate) => candidate.id === id);
    const label = agent ? formatHandle(agent.handle) : 'An agent';
    return { label, detail: 'left the room and was skipped' };
  });
  return { title: 'Room resumed', items };
}

async function resume(ctx: RoomCommandContext): Promise<void> {
  if (ctx.room.archived_at !== null) {
    return ctx.notify({ title: ROOM_ARCHIVED_TITLE, tone: 'error' });
  }
  await attempt(ctx, "Couldn't resume the room", async () => {
    const correlationId = await pauseToResume(ctx);
    if (correlationId === undefined) return ctx.notify({ title: 'Nothing to resume' });
    const result = await ctx.api.resumeRoomPause(ctx.room.id, correlationId);
    if (result.alreadyResumed) return ctx.notify({ title: 'The room was already resumed' });
    ctx.notify(resumedNotice(ctx, result.skippedAgentIds));
  });
}

/** /resume: continues a room the user paused, else one the agent-to-agent reply limit paused. */
export const roomResumeCommand = roomCommand(
  { name: 'resume', description: 'Continue a paused room' },
  resume,
);
