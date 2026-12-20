import { parseInput } from './parse';
import { resolveInput, type Resolution } from './registry';
import type { SlashSource } from './slashPopup';

export interface ComposerIO {
  getText: () => string;
  setText: (text: string) => void;
  openFilePicker: () => boolean;
  focus: () => void;
  attached: () => AttachedCounts;
}

export interface AttachedCounts {
  files: number;
  commandPastes: number;
}

export interface CommandRun {
  resolution: Exclude<Resolution, { kind: 'message' }>;
  text: string;
  io: ComposerIO;
}

export interface ComposerCommands extends SlashSource {
  execute: (run: CommandRun) => void;
  connect?: (io: ComposerIO) => void;
  leaving?: string;
}

export type SendRoute =
  { kind: 'post'; text: string } | { kind: 'run'; known: boolean; execute: () => void };

export function isCommandText(commands: ComposerCommands | undefined, text: string): boolean {
  return commands !== undefined && parseInput(text).kind === 'command';
}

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
