import { saveFile } from '../../files/download';
import { COPIED_TEXT, COPY_FAILED_TEXT } from '../useCopy';
import { failureText } from './failureText';
import { taskCommands } from './taskCommands';
import { refuseWithFiles } from './threadCommandSupport';
import { readWholeThread, threadMarkdown } from './threadExport';
import type { CommandContext, NoticeItem, SlashCommand, Surface } from './types';

export const NO_REPLY_TEXT = 'There is no agent reply to copy yet.';
export const EXPORT_FAILED_TEXT = "Couldn't export this thread. Try again.";
export const EMPTY_EXPORT_TEXT = 'There are no messages to export yet.';

const BOTH = ['room', 'chat'] as const;

async function runCopy(ctx: CommandContext): Promise<void> {
  const reply = ctx.lastAgentReply();
  if (!reply) return ctx.notify({ title: NO_REPLY_TEXT });
  try {
    await navigator.clipboard.writeText(reply);
    ctx.notify({ title: COPIED_TEXT });
  } catch {
    // The text is shown so it can still be selected and copied by hand.
    ctx.notify({ title: COPY_FAILED_TEXT, body: reply, tone: 'error' });
  }
}

async function runExport(ctx: CommandContext): Promise<void> {
  const members = ctx.surface === 'room' ? ctx.members : [ctx.agent];
  try {
    const items = await readWholeThread(ctx.api, ctx.threadId);
    const text = threadMarkdown(items, ctx.threadId, [...ctx.agents, ...members]);
    if (text === undefined) return ctx.notify({ title: EMPTY_EXPORT_TEXT });
    const name = `thread-${ctx.threadId}.md`;
    saveFile({ name, blob: new Blob([text], { type: 'text/markdown' }) });
    ctx.notify({ title: `Exported ${name}` });
  } catch (error) {
    ctx.notify({ title: failureText(error, EXPORT_FAILED_TEXT), tone: 'error' });
  }
}

function helpItem(command: SlashCommand): NoticeItem {
  const { name, aliases = [], argsHint, description } = command;
  const label = argsHint ? `/${name} ${argsHint}` : `/${name}`;
  if (aliases.length === 0) return { label, detail: description };
  const also = aliases.map((alias) => `/${alias}`).join(', ');
  return { label, detail: `${description} (also ${also})` };
}

/**
 * Builds /help, which needs the registry that holds it.
 * @param list - the registry's `list`, read when the command runs.
 * @returns the command.
 */
export function createHelpCommand(
  list: (surface: Surface) => readonly SlashCommand[],
): SlashCommand {
  return {
    name: 'help',
    surfaces: BOTH,
    description: 'List the commands you can use here',
    run: (ctx) => ctx.notify({ title: 'Commands', items: list(ctx.surface).map(helpItem) }),
  };
}

/** The conversation commands; /help comes from {@link createHelpCommand}. */
export const chatCommands: readonly SlashCommand[] = [
  {
    name: 'new',
    aliases: ['clear'],
    surfaces: ['chat'],
    description: 'Start a new chat',
    run: (ctx) => {
      if (!refuseWithFiles(ctx)) ctx.navigation.newChat();
    },
  },
  { name: 'copy', surfaces: BOTH, description: 'Copy the last agent reply', run: runCopy },
  {
    name: 'export',
    surfaces: BOTH,
    description: 'Download this thread as Markdown',
    run: runExport,
  },
  ...taskCommands,
  {
    name: 'attach',
    surfaces: BOTH,
    description: 'Attach files to your message',
    run: (ctx) => ctx.openFilePicker(),
  },
  {
    name: 'files',
    surfaces: BOTH,
    description: 'Open shared files',
    run: (ctx) => ctx.navigation.openSharedFiles(),
  },
];
