import { AGENT_MEMORY_MAX_CONTENT_CHARS, CreateAgentMemory } from '@magnet/api-contract';
import type { AgentMemory } from '@magnet/api-contract';
import { ApiError, type Api } from '../../api';
import type { AgentMemoryApi } from '../agentMemoryApi';
import { formatHandle } from '../handle';
import {
  agentCommand,
  attempt,
  fail,
  NOTICE_PAGE_SIZE,
  type AgentTarget,
} from './agentCommandSupport';
import type { CommandContext } from './types';

const USAGE = 'Use /memory [list], /memory add <text> or /memory forget <number>.';
const SUBCOMMAND = /^(?<verb>\S*)\s*(?<rest>[\s\S]*)$/;
const NUMBER = /^[1-9]\d*$/;
const ADD = /^add(?:\s|$)/i;

const shownByClient = new WeakMap<Api, Map<string, AgentMemory[]>>();

function shownOf(api: Api, agentId: string): AgentMemory[] {
  const agents = shownByClient.get(api) ?? new Map<string, AgentMemory[]>();
  shownByClient.set(api, agents);
  const shown = agents.get(agentId) ?? [];
  agents.set(agentId, shown);
  return shown;
}

function numberOf(shown: AgentMemory[], memory: AgentMemory): number {
  const index = shown.findIndex((known) => known.id === memory.id);
  if (index < 0) return shown.push(memory);
  shown[index] = memory;
  return index + 1;
}

interface Job {
  ctx: CommandContext;
  memories: AgentMemoryApi;
  agent: AgentTarget['agent'];
}

async function list(job: Job, pageToken?: string): Promise<void> {
  const { ctx, memories, agent } = job;
  const page = await memories.list(agent.id, { limit: NOTICE_PAGE_SIZE, pageToken });
  const shown = shownOf(ctx.api, agent.id);
  const items = page.items.map((memory) => ({
    label: `${String(numberOf(shown, memory))}. ${memory.content}`,
    detail: memory.trust === 'trusted' ? memory.kind : `${memory.kind}, written by the agent`,
  }));
  const next = page.nextPageToken;
  const more = () => void attempt(ctx, 'Could not load memories', () => list(job, next));
  ctx.notify({
    title: `Memories of ${formatHandle(agent.handle)}`,
    body: items.length === 0 ? 'No memories.' : 'Remove one with /memory forget <number>.',
    items,
    actions: next === undefined ? [] : [{ label: 'Show more', run: more }],
  });
}

async function add({ ctx, memories, agent }: Job, content: string): Promise<void> {
  const memory = CreateAgentMemory.safeParse({ kind: 'fact', content });
  if (!memory.success) {
    const limit = String(AGENT_MEMORY_MAX_CONTENT_CHARS);
    return fail(ctx, 'Memory not added', `Write 1 to ${limit} characters after /memory add.`);
  }
  await memories.create(agent.id, memory.data);
  ctx.notify({ title: `Memory added to ${formatHandle(agent.handle)}`, body: content });
}

async function remove({ ctx, memories, agent }: Job, typed: string, memory: AgentMemory) {
  try {
    await memories.remove(agent.id, memory.id);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'not_found') throw error;
    return fail(ctx, `Memory ${typed} is already gone`, memory.content);
  }
  ctx.notify({ title: `Forgot memory ${typed}`, body: memory.content });
}

async function forget(job: Job, typed: string): Promise<void> {
  const { ctx, agent } = job;
  if (!NUMBER.test(typed)) return fail(ctx, 'Nothing forgotten', USAGE);
  const memory = shownOf(ctx.api, agent.id)[Number(typed) - 1];
  if (!memory) {
    const body = 'Run /memory list, then use a number it shows for this agent.';
    return fail(ctx, `No memory ${typed} has been shown`, body);
  }
  let pressed = false;
  const run = (): void => {
    if (pressed) return;
    pressed = true;
    void attempt(ctx, 'Could not forget the memory', () => remove(job, typed, memory));
  };
  const actions = [{ label: 'Forget', run }];
  ctx.notify({ title: `Forget memory ${typed}?`, body: memory.content, actions });
}

const SUBCOMMANDS: Readonly<Record<string, [string, (job: Job, rest: string) => Promise<void>]>> = {
  '': ['Could not load memories', (job) => list(job)],
  list: ['Could not load memories', (job) => list(job)],
  add: ['Could not add the memory', add],
  forget: ['Could not forget the memory', forget],
};

function runMemory(ctx: CommandContext, { agent, text }: AgentTarget): void | Promise<void> {
  const { verb = '', rest = '' } = SUBCOMMAND.exec(text)?.groups ?? {};
  const key = verb.toLowerCase();
  const entry = Object.hasOwn(SUBCOMMANDS, key) ? SUBCOMMANDS[key] : undefined;
  if (!entry) return fail(ctx, `Unknown memory action ${verb}`, USAGE);
  const { memories } = ctx.api;
  if (!memories) return fail(ctx, 'Memory is not available');
  const [failure, action] = entry;
  return attempt(ctx, failure, () => action({ ctx, memories, agent }, rest));
}

export const memoryCommand = agentCommand(
  {
    name: 'memory',
    argsHint: '[@handle] [list|add <text>|forget <n>]',
    freeText: ({ text }) => ADD.test(text),
    description: 'List, add or forget memories',
  },
  runMemory,
);
