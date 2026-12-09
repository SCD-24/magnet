import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import type { RoomDetail } from '../roomsApi';
import { Composer, type ComposerDraft } from './Composer';
import { PaneCommandExtras, type PaneCommands } from './commands/usePaneCommands';
import { roomSendNow } from './roomSendNow';
import { providerLockProps } from './composerLock';
import { useProviderGate } from '../onboarding/providerGate';
import type { useChat } from './useChat';

/** Hint shown while a draft would wake nobody. */
export const NO_WAKE_HINT = 'No one will be woken. Name an agent by handle or set a lead';
const EVERYONE_HANDLE = 'everyone';
const MIN_FOR_EVERYONE = 2;
const ARCHIVED_REASON = 'This room is archived and read-only';

/** Props of RoomComposer. */
export interface RoomComposerProps {
  room: Room;
  agents: Agent[];
  members: Agent[];
  detail: RoomDetail;
  chat: ReturnType<typeof useChat>;
  commands: PaneCommands;
  onUnauthorized: () => void;
  focusComposer?: boolean;
  draft?: ComposerDraft;
}

/** The handles the composer offers: every member, plus @everyone once two or more can be woken. */
export function mentionHandles(members: Agent[]): string[] {
  const handles = members.map((member) => member.handle.replace(/^@/, ''));
  return handles.length >= MIN_FOR_EVERYONE ? [...handles, EVERYONE_HANDLE] : handles;
}

/** The room's composer, with its slash command extras. */
export function RoomComposer(props: RoomComposerProps) {
  const { room, members, chat, focusComposer, commands, draft } = props;
  const gated = useProviderGate() !== null;
  const archived = room.archived_at !== null;
  const noWake = room.lead_agent_id === null && members.length === 0;
  return (
    <>
      <Composer
        commands={commands.host.composer}
        busy={chat.posting}
        onSend={chat.send}
        {...roomSendNow(chat, props.detail, props.agents)}
        attachments={{ threadId: chat.threadId, onUnauthorized: props.onUnauthorized }}
        handle={room.title}
        mentionHandles={mentionHandles(members)}
        noMentionHint={noWake ? NO_WAKE_HINT : undefined}
        {...providerLockProps(gated)}
        {...(archived ? { disabled: true, disabledReason: ARCHIVED_REASON } : {})}
        focusOnMount={focusComposer}
        draft={draft}
      />
      <PaneCommandExtras commands={commands} />
    </>
  );
}
