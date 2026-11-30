import { ApiError, describeApiError, isUnauthorized, type Agent } from '../../api';
import { formatHandle } from '../handle';
import type { CommandArgs, CommandContext, NoticeItem, SlashCommand } from './types';

/** Most lines one notice card lists before offering the rest. */
export const NOTICE_PAGE_SIZE = 20;

/** The agent a command acts on and the arguments left after its handle. */
export interface AgentTarget {
  agent: Agent;
  text: string;
}

const REASONS: Readonly<Record<string, string>> = {
  memory_unavailable: 'Memory is unavailable right now. Try again in a moment.',
  memory_limit_reached: 'This agent holds the most memories it can. Forget one first.',
};

/**
 * Shows an error notice.
 * @param ctx - the command context.
 * @param title - what went wrong.
 * @param body - what to do about it.
 */
export function fail(ctx: CommandContext, title: string, body?: string): void {
  ctx.notify({ title, body, tone: 'error' });
}

function reasonOf(error: unknown): string {
  if (isUnauthorized(error)) return describeApiError(error);
  const known = error instanceof ApiError ? REASONS[error.reason] : undefined;
  return known ?? 'Try again.';
}

/**
 * Runs a call and turns its failure into an error notice.
 * @param ctx - the command context.
 * @param failure - the notice title when it fails.
 * @param action - the call.
 */
export async function attempt(
  ctx: CommandContext,
  failure: string,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    fail(ctx, failure, reasonOf(error));
  }
}

function sameHandle(agent: Agent, handle: string): boolean {
  return formatHandle(agent.handle).toLowerCase() === formatHandle(handle).toLowerCase();
}

function chatTarget(
  ctx: Extract<CommandContext, { surface: 'chat' }>,
  args: CommandArgs,
): AgentTarget | undefined {
  if (args.handle === undefined) return { agent: ctx.agent, text: args.raw };
  if (sameHandle(ctx.agent, args.handle)) return { agent: ctx.agent, text: args.text };
  const own = formatHandle(ctx.agent.handle);
  fail(ctx, `This chat's commands apply to ${own} only`);
  return undefined;
}

function roomTarget(
  ctx: Extract<CommandContext, { surface: 'room' }>,
  args: CommandArgs,
): AgentTarget | undefined {
  const { handle } = args;
  const [only] = ctx.members;
  if (handle === undefined && only && ctx.members.length === 1) {
    return { agent: only, text: args.raw };
  }
  const member = handle && ctx.members.find((agent) => sameHandle(agent, handle));
  if (member) return { agent: member, text: args.text };
  const title = handle ? `${formatHandle(handle)} is not in this room` : 'Say which agent';
  const names = ctx.members.map((agent) => formatHandle(agent.handle)).join(', ');
  fail(ctx, title, names ? `Members: ${names}` : 'This room has no agents.');
  return undefined;
}

/**
 * The agent a command acts on: the chat's agent in a 1:1, the '@handle' member in a room (or its
 * only member). Notifies why when there is none.
 * @param ctx - the command context.
 * @param args - the typed arguments.
 * @returns the target, or undefined after an error notice.
 */
export function resolveAgent(ctx: CommandContext, args: CommandArgs): AgentTarget | undefined {
  return ctx.surface === 'chat' ? chatTarget(ctx, args) : roomTarget(ctx, args);
}

/** A command offered on both surfaces that acts on one agent. */
export function agentCommand(
  spec: Pick<SlashCommand, 'name' | 'aliases' | 'argsHint' | 'freeText' | 'description'>,
  run: (ctx: CommandContext, target: AgentTarget) => void | Promise<void>,
): SlashCommand {
  return {
    argsHint: '[@handle]',
    ...spec,
    surfaces: ['room', 'chat'],
    run: (ctx, args) => {
      const target = resolveAgent(ctx, args);
      return target && run(ctx, target);
    },
  };
}

/**
 * Notifies a long list one page at a time, with a button for the next page.
 * @param ctx - the command context.
 * @param head - title and body of every page.
 * @param items - all lines.
 * @param start - index of the first line of this page.
 */
export function notifyPaged(
  ctx: CommandContext,
  head: { title: string; body?: string },
  items: readonly NoticeItem[],
  start = 0,
): void {
  const end = start + NOTICE_PAGE_SIZE;
  const rest = items.length - end;
  const more = {
    label: `Show more (${String(rest)} left)`,
    run: () => notifyPaged(ctx, head, items, end),
  };
  ctx.notify({ ...head, items: items.slice(start, end), actions: rest > 0 ? [more] : [] });
}
