import { TASK_CANCEL_MAX_TASKS } from '@magnet/runtime-contracts';
import { ApiError, type Agent } from '../../api';
import { formatHandle } from '../handle';
import { STATUS_TOO_SOON_TEXT } from '../StatusSnapshot';
import { snapshotFromServer, STATUS_FAILED_TEXT } from '../statusSnapshot';
import { STOP_FAILED_TEXT } from '../stopState';
import { failureText } from './failureText';
import type { CommandArgs, CommandContext, NoticeItem, SlashCommand } from './types';

const TYPE_TASK_CREATED = 'task.created';
const HTTP_TOO_MANY_REQUESTS = 429;
const BOTH = ['room', 'chat'] as const;

export const NOTHING_RUNNING_TEXT = 'Nothing is running.';

/** Which agent owns each task. */
type Owners = ReadonlyMap<string, Agent>;

function fail(ctx: CommandContext, title: string, body?: string): void {
  ctx.notify({ title, body, tone: 'error' });
}

function sameHandle(a: string, b: string): boolean {
  return formatHandle(a).toLowerCase() === formatHandle(b).toLowerCase();
}

function agentsHere(ctx: CommandContext): readonly Agent[] {
  return ctx.surface === 'room' ? ctx.members : [ctx.agent];
}

/** Reads the arguments; notifies and returns null when they name no agent of this surface. */
function parseTarget(
  ctx: CommandContext,
  name: string,
  args: CommandArgs,
): { agent?: Agent } | null {
  if (args.text !== '') {
    fail(ctx, `Usage: /${name} [@handle]`);
    return null;
  }
  const { handle } = args;
  if (handle === undefined) return {};
  const agent = agentsHere(ctx).find((candidate) => sameHandle(candidate.handle, handle));
  if (agent) return { agent };
  const where = ctx.surface === 'room' ? 'in this room' : 'in this chat';
  fail(ctx, `No agent ${formatHandle(handle)} ${where}`);
  return null;
}

/** In a room, the owners come from the latest page's task.created events and open tasks. */
async function readOwners(ctx: CommandContext): Promise<Owners> {
  if (ctx.surface === 'chat') {
    return new Map(ctx.pendingTaskIds.map((id) => [id, ctx.agent]));
  }
  const page = await ctx.api.getLatestThreadEvents(ctx.threadId);
  const owners = new Map<string, Agent>();
  for (const event of [...page.openTasks, ...page.events]) {
    if (event.type !== TYPE_TASK_CREATED || !('payload' in event)) continue;
    const agent = ctx.members.find((member) => member.id === event.payload.ownerAgentId);
    if (agent) owners.set(String(event.payload.taskId), agent);
  }
  return owners;
}

function ownedBy(ids: readonly string[], owners: Owners, agent: Agent): string[] {
  return ids.filter((id) => owners.get(id)?.id === agent.id);
}

/** A 1:1 chat stops the running task (the queued ones then run); a room stops all, or one agent's. */
async function tasksToStop(ctx: CommandContext, agent: Agent | undefined) {
  if (ctx.surface === 'chat') return ctx.pendingTaskIds.slice(0, 1);
  if (!agent) return [...ctx.pendingTaskIds];
  return ownedBy(ctx.pendingTaskIds, await readOwners(ctx), agent);
}

async function cancelAll(ctx: CommandContext, ids: string[]): Promise<void> {
  const cancel = ctx.api.cancelTasks;
  if (!cancel) throw new Error('cancel unavailable');
  for (let from = 0; from < ids.length; from += TASK_CANCEL_MAX_TASKS) {
    await cancel(ids.slice(from, from + TASK_CANCEL_MAX_TASKS));
  }
}

function idleTitle(agent: Agent | undefined): string {
  return agent ? `${formatHandle(agent.handle)} has nothing running.` : NOTHING_RUNNING_TEXT;
}

async function runStop(ctx: CommandContext, args: CommandArgs): Promise<void> {
  const target = parseTarget(ctx, 'stop', args);
  if (!target) return;
  try {
    const ids = await tasksToStop(ctx, target.agent);
    if (ids.length === 0) return ctx.notify({ title: idleTitle(target.agent) });
    await cancelAll(ctx, ids);
    const count = ids.length === 1 ? '1 task' : `${String(ids.length)} tasks`;
    ctx.notify({ title: `Stop requested for ${count}.` });
  } catch (error) {
    fail(ctx, failureText(error, STOP_FAILED_TEXT));
  }
}

function statusFailure(error: unknown): string {
  const tooSoon = error instanceof ApiError && error.status === HTTP_TOO_MANY_REQUESTS;
  return tooSoon ? STATUS_TOO_SOON_TEXT : failureText(error, STATUS_FAILED_TEXT);
}

async function statusItem(
  ctx: CommandContext,
  taskId: string,
  agent: Agent | undefined,
): Promise<NoticeItem> {
  const handle = agent && formatHandle(agent.handle);
  const label = handle ?? 'Agent';
  try {
    if (!ctx.api.taskStatus) return { label, detail: STATUS_FAILED_TEXT };
    const response = await ctx.api.taskStatus(taskId);
    return { label, detail: snapshotFromServer(response, handle).body };
  } catch (error) {
    return { label, detail: statusFailure(error) };
  }
}

async function showStatus(ctx: CommandContext, agent: Agent | undefined): Promise<void> {
  if (ctx.pendingTaskIds.length === 0) return ctx.notify({ title: idleTitle(agent) });
  // Without a handle the owners only name the lines, so a failed read still shows the status.
  const read = readOwners(ctx);
  const owners = await (agent ? read : read.catch((): Owners => new Map()));
  const ids = agent ? ownedBy(ctx.pendingTaskIds, owners, agent) : ctx.pendingTaskIds;
  if (ids.length === 0) return ctx.notify({ title: idleTitle(agent) });
  const items = await Promise.all(ids.map((id) => statusItem(ctx, id, owners.get(id))));
  ctx.notify({ title: 'Status snapshot', items });
}

async function runStatus(ctx: CommandContext, args: CommandArgs): Promise<void> {
  const target = parseTarget(ctx, 'status', args);
  if (!target) return;
  try {
    await showStatus(ctx, target.agent);
  } catch (error) {
    fail(ctx, failureText(error, STATUS_FAILED_TEXT));
  }
}

/** /stop and /status: the commands that act on the thread's pending tasks. */
export const taskCommands: readonly SlashCommand[] = [
  {
    name: 'stop',
    surfaces: BOTH,
    argsHint: '[@handle]',
    description: 'Stop what is running',
    run: runStop,
  },
  {
    name: 'status',
    surfaces: BOTH,
    argsHint: '[@handle]',
    description: 'Show what is running',
    run: runStatus,
  },
];
