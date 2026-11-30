import type { Room } from '@magnet/api-contract';
import type { Agent } from '../../api';
import { makeApi } from '../../test/appApi-harness';
import type {
  ChatCommandContext,
  CommandContext,
  NoticeCard,
  RoomCommandContext,
  SlashCommand,
} from './types';

export const dev: Agent = { id: 'A1', handle: 'dev', status: 'active' };
export const ops: Agent = { id: 'A2', handle: 'ops', status: 'active' };

function base() {
  return {
    agents: [dev, ops],
    threadId: 'TH1',
    pendingTaskIds: [] as string[],
    api: {
      ...makeApi([dev, ops]),
      taskStatus: jest.fn(),
      cancelTasks: jest.fn().mockResolvedValue({}),
    },
    openPanelTab: jest.fn(),
    openSettings: jest.fn(),
    notify: jest.fn<void, [NoticeCard]>(),
    /** True while the user is in this chat; tests return false to be away. */
    isOpen: jest.fn(() => true),
    withdraw: jest.fn<void, [NoticeCard]>(),
    /** Files in the composer; tests set a count to see a refusal. */
    attachedFiles: jest.fn(() => 0),
    setComposerText: jest.fn(),
    openFilePicker: jest.fn(),
    beginLeaving: jest.fn(() => jest.fn()),
    lastAgentReply: jest.fn<string | undefined, []>(),
    navigation: {
      newChat: jest.fn(),
      openAgentChat: jest.fn(),
      openSharedFiles: jest.fn(),
      openRoutineDialog: jest.fn(),
      signOut: jest.fn().mockResolvedValue(undefined),
    },
  };
}

export function chatContext(pendingTaskIds: string[] = []) {
  return {
    ...base(),
    pendingTaskIds,
    surface: 'chat' as const,
    agent: dev,
  } satisfies ChatCommandContext;
}

export function roomContext(pendingTaskIds: string[] = []) {
  const room = { id: 'TH1' } as Room;
  const ctx = { ...base(), pendingTaskIds, surface: 'room' as const, room };
  return { ...ctx, members: [dev, ops], onRoomChange: jest.fn() } satisfies RoomCommandContext;
}

/** Runs the named command of a list with the typed arguments. */
export async function run(
  commands: readonly SlashCommand[],
  name: string,
  ctx: CommandContext,
  args: { handle?: string; text?: string; raw?: string } = {},
): Promise<void> {
  const command = commands.find((candidate) => candidate.name === name);
  if (!command) throw new Error(`no command ${name}`);
  await command.run(ctx, { text: '', raw: '', ...args });
}

export function lastCard(ctx: { notify: jest.Mock<void, [NoticeCard]> }): NoticeCard {
  const card = ctx.notify.mock.lastCall?.[0];
  if (!card) throw new Error('no notice');
  return card;
}
