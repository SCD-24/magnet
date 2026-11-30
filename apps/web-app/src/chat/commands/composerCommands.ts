import { parseInput } from './parse';
import { resolveInput, type Resolution } from './registry';
import type { SlashSource } from './slashPopup';

/** What a command may do to the composer it was sent from. */
export interface ComposerIO {
  /** The text in the box now. */
  getText: () => string;
  /** Replaces the text, focuses the box and puts the caret at the end. */
  setText: (text: string) => void;
  /** Opens the attach file picker; false when this composer cannot attach files. */
  openFilePicker: () => boolean;
  focus: () => void;
  /** The files in the tray now, and how many were pasted into a command draft. */
  attached: () => AttachedCounts;
}

/** The files a composer holds. */
export interface AttachedCounts {
  files: number;
  /** Files made from a long paste while the draft was a command. */
  commandPastes: number;
}

/** One send that is not posted: a command to run, or an unknown command to report. */
export interface CommandRun {
  resolution: Exclude<Resolution, { kind: 'message' }>;
  /** The text that was sent, to put back when the command fails. */
  text: string;
  io: ComposerIO;
}

/** Slash commands of a composer: the popup's commands and what sending one does. */
export interface ComposerCommands extends SlashSource {
  /** Runs a command or reports an unknown one; never posts. */
  execute: (run: CommandRun) => void;
  /** Tells the commands which composer is on screen, so a run from elsewhere sees its files. */
  connect?: (io: ComposerIO) => void;
  /** The command of this thread that opens another chat and is still running, if any. */
  leaving?: string;
}

/** What one send does: post this text, or run a command (or report an unknown one) instead. */
export type SendRoute =
  | { kind: 'post'; text: string }
  /** `known` is false for an unknown command, whose draft stays to be corrected. */
  | { kind: 'run'; known: boolean; execute: () => void };

/**
 * Whether sending this text runs or reports a command instead of posting it.
 * @param commands - the composer's commands; without them nothing is a command.
 * @param text - the trimmed text.
 * @returns true for '/name …', false for a message and for the '//' escape.
 */
export function isCommandText(commands: ComposerCommands | undefined, text: string): boolean {
  return commands !== undefined && parseInput(text).kind === 'command';
}

/**
 * Routes one send: a command runs through `commands` and is not posted; a '//' escape posts one
 * literal '/'; anything else posts as typed. Nothing is done yet, so the caller can clear the box
 * before a command puts text in it.
 * @param commands - the composer's commands; without them every text is posted as typed.
 * @param text - the trimmed text.
 * @param io - the composer, for the command.
 * @returns the text to post, or the command run to execute.
 */
export function routeSend(
  commands: ComposerCommands | undefined,
  text: string,
  io: ComposerIO,
): SendRoute {
  if (!commands) return { kind: 'post', text };
  const resolution = resolveInput(commands.registry, text, commands.surface);
  if (resolution.kind === 'message') return { kind: 'post', text: resolution.text };
  const execute = (): void => commands.execute({ resolution, text, io });
  return { kind: 'run', known: resolution.kind === 'command', execute };
}
