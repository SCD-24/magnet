import type { ThreadContextUsage } from '@magnet/api-contract';
import type { Agent } from '../../api';
import { formatHandle } from '../handle';
import { attemptThread, reportFailure, threadsOf } from './threadCommandSupport';
import type {
  CommandArgs,
  CommandContext,
  NoticeCard,
  RoomCommandContext,
  SlashCommand,
} from './types';

const BOTH = ['room', 'chat'] as const;
const PERCENT = 100;

/**
 * Said once a compaction was asked for. It promises no outcome: a thread with nothing new to
 * summarise is left as it is, with no divider.
 */
export const COMPACTING_NOTICE: NoticeCard = {
  title: 'Compacting…',
  body:
    'Older messages are being summarised. A divider marks the point once that is done. ' +
    'If there is nothing new to summarise, the thread stays as it is.',
};
export const NO_MODEL_CALL_TEXT =
  'Nothing to measure yet: the newest message has not reached the model.';
export const BTW_USAGE_ROOM = 'Usage: /btw @handle <question>';
export const BTW_USAGE_CHAT = 'Usage: /btw <question>';

function bareHandle(handle: string): string {
  return handle.replace(/^@+/, '').toLowerCase();
}

/** The room member named by a leading '@handle'; notifies when it names no member. */
function memberNamed(ctx: RoomCommandContext, handle: string): Agent | undefined {
  const wanted = bareHandle(handle);
  const member = ctx.members.find((candidate) => bareHandle(candidate.handle) === wanted);
  if (!member) ctx.notify({ title: `${formatHandle(handle)} is not in this room`, tone: 'error' });
  return member;
}

/** Which agent compacts: a 1:1 chat's own; in a room the named member, else the room's lead. */
function compactTarget(ctx: CommandContext, args: CommandArgs): { agentId?: string } | undefined {
  if (ctx.surface === 'chat' || args.handle === undefined) return {};
  const member = memberNamed(ctx, args.handle);
  return member && { agentId: member.id };
}

async function compact(ctx: CommandContext, args: CommandArgs): Promise<void> {
  const threads = threadsOf(ctx);
  const target = threads && compactTarget(ctx, args);
  if (!threads || !target) return;
  await attemptThread(ctx, "Couldn't compact this thread", async () => {
    await threads.compactThread(ctx.threadId, target.agentId);
    ctx.notify(COMPACTING_NOTICE);
  });
}

/**
 * The /context card: the share of the context window in use, with a gauge and the model.
 * @param usage - the thread's context use.
 * @returns the card.
 */
export function contextNotice(usage: ThreadContextUsage): NoticeCard {
  const { inputTokens, contextWindow, model, estimated } = usage;
  if (model === null) return { title: 'Context', body: NO_MODEL_CALL_TEXT };
  const share = Math.round((inputTokens / contextWindow) * PERCENT);
  const window = `${contextWindow.toLocaleString()}${estimated ? ' (estimated)' : ''}`;
  const text = `${inputTokens.toLocaleString()} of ${window} tokens`;
  const meter = { value: inputTokens, max: contextWindow, label: 'Context window in use', text };
  return { title: `Context: ${String(share)}% used`, body: `Model: ${model}`, meter };
}

async function context(ctx: CommandContext): Promise<void> {
  const threads = threadsOf(ctx);
  if (!threads) return;
  await attemptThread(ctx, "Couldn't read the context use", async () => {
    ctx.notify(contextNotice(await threads.getThreadContext(ctx.threadId)));
  });
}

/** The room member a side question goes to: the one named, else the only member. */
function sideTarget(ctx: RoomCommandContext, args: CommandArgs): Agent | undefined {
  if (args.handle !== undefined) return memberNamed(ctx, args.handle);
  const [only, ...others] = ctx.members;
  if (only && others.length === 0) return only;
  ctx.notify({ title: BTW_USAGE_ROOM, body: 'Name the member to ask.', tone: 'error' });
  return undefined;
}

/** The question and, in a room, the member it goes to; notifies when either is missing. */
function sideQuestion(
  ctx: CommandContext,
  args: CommandArgs,
): { targetAgentId?: string } | undefined {
  const question = ctx.surface === 'room' && args.handle !== undefined ? args.text : args.raw;
  if (question === '') {
    const usage = ctx.surface === 'room' ? BTW_USAGE_ROOM : BTW_USAGE_CHAT;
    ctx.notify({ title: usage, tone: 'error' });
    return undefined;
  }
  if (ctx.surface === 'chat') return { targetAgentId: undefined };
  const member = sideTarget(ctx, args);
  return member && { targetAgentId: member.id };
}

async function btw(ctx: CommandContext, args: CommandArgs): Promise<void> {
  if (!ctx.sendSide) return ctx.notify({ title: 'Side questions are not available here.' });
  const target = sideQuestion(ctx, args);
  if (!target) return;
  try {
    // As typed: in a room the '@handle' stays in the text, as in any message there.
    await ctx.sendSide(args.raw, target.targetAgentId);
  } catch (error) {
    reportFailure(ctx, "Couldn't send your side question", error);
  }
}

/** /compact, /context and /btw, in rooms and 1:1 chats. */
export const threadInfoCommands: readonly SlashCommand[] = [
  {
    name: 'compact',
    surfaces: BOTH,
    argsHint: '[@handle]',
    description: 'Summarise older messages to free up context',
    run: compact,
  },
  {
    name: 'context',
    surfaces: BOTH,
    description: 'Show how much of the context window is in use',
    run: context,
  },
  {
    name: 'btw',
    surfaces: BOTH,
    argsHint: '[@handle] <question>',
    freeText: true,
    description: 'Ask a side question without taking over the thread',
    run: btw,
  },
];
