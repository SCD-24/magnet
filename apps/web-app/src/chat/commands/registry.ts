import { parseInput } from './parse';
import type { CommandArgs, NoticeCard, SlashCommand, Surface } from './types';

export interface CommandRegistry {
  list: (surface: Surface) => readonly SlashCommand[];
  find: (name: string, surface: Surface) => SlashCommand | undefined;
  match: (query: string, surface: Surface) => readonly SlashCommand[];
}

export type Resolution =
  | { kind: 'message'; text: string }
  | { kind: 'command'; command: SlashCommand; args: CommandArgs }
  | { kind: 'unknown'; name: string };

function namesOf(command: SlashCommand): string[] {
  return [command.name, ...(command.aliases ?? [])];
}

function assertUnique(commands: readonly SlashCommand[]): void {
  const taken = new Set<string>();
  const keys = commands.flatMap((command) =>
    command.surfaces.flatMap((surface) => namesOf(command).map((name) => `${surface} /${name}`)),
  );
  for (const key of keys) {
    if (taken.has(key)) throw new Error(`Duplicate slash command: ${key}`);
    taken.add(key);
  }
}

export function createRegistry(...groups: readonly (readonly SlashCommand[])[]): CommandRegistry {
  const commands = groups.flat();
  assertUnique(commands);
  const list = (surface: Surface) => commands.filter((c) => c.surfaces.includes(surface));
  return {
    list,
    find: (name, surface) => {
      const wanted = name.toLowerCase();
      return list(surface).find((c) => namesOf(c).includes(wanted));
    },
    match: (query, surface) => {
      const prefix = query.toLowerCase();
      return list(surface).filter((c) => namesOf(c).some((name) => name.startsWith(prefix)));
    },
  };
}

export function resolveInput(
  registry: CommandRegistry,
  input: string,
  surface: Surface,
): Resolution {
  const parsed = parseInput(input);
  if (parsed.kind === 'message') return parsed;
  const command = registry.find(parsed.name, surface);
  if (!command) return { kind: 'unknown', name: parsed.name };
  return { kind: 'command', command, args: parsed.args };
}

export function unknownCommandNotice(name: string): NoticeCard {
  return { title: `Unknown command /${name} - type /help`, tone: 'error' };
}
