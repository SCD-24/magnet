import type { Agent, Api } from '../../api';
import { agentCommands } from './agentCommands';
import { createRegistry, resolveInput } from './registry';
import type { CommandContext, NoticeCard } from './types';

export const ADA: Agent = { id: 'a1', handle: 'ada', status: 'active', version: 3 };
export const BOB: Agent = { id: 'a2', handle: '@bob', status: 'active', version: 1 };

const registry = createRegistry(agentCommands);

/** A context with jest fakes; `members` makes it a room. */
export function setup(api: object = {}, members?: Agent[]) {
  const notices: NoticeCard[] = [];
  const openPanelTab = jest.fn();
  const openRoutineDialog = jest.fn();
  const onAgentSaved = jest.fn();
  const base = {
    agents: [ADA, BOB],
    threadId: 't1',
    api: api as Api,
    openPanelTab,
    onAgentSaved,
    notify: (card: NoticeCard) => notices.push(card),
    navigation: { openRoutineDialog },
  };
  const surface = members ? { surface: 'room', members } : { surface: 'chat', agent: ADA };
  const ctx = { ...base, ...surface } as unknown as CommandContext;
  const send = async (input: string): Promise<void> => {
    const found = resolveInput(registry, input, ctx.surface);
    if (found.kind !== 'command') throw new Error(`not a command: ${input}`);
    await found.command.run(ctx, found.args);
  };
  const last = (): NoticeCard => notices[notices.length - 1] as NoticeCard;
  /** Presses a notice button and lets its call settle. */
  const press = async (card: NoticeCard): Promise<void> => {
    card.actions?.[0]?.run();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { send, notices, last, press, openPanelTab, openRoutineDialog, onAgentSaved };
}
