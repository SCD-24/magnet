import { parseInput } from './parse';
import type { CommandArgs, NoticeCard, SlashCommand, Surface } from './types';

/** The commands of the app, looked up per surface. */
export interface CommandRegistry {
  /** The surface's commands, in registration order. */
  list: (surface: Surface) => readonly SlashCommand[];
  /** The surface's command with this name or alias. */
  find: (name: string, surface: Surface) => SlashCommand | undefined;
  /** The surface's commands whose name or an alias starts with `query` (without the '/'). */
  match: (query: string, surface: Surface) => readonly SlashCommand[];
}

/** What to do with composer text on send. */
export type Resolution =
  | { kind: 'message'; text: string }
  | { kind: 'command'; command: SlashCommand; args: CommandArgs }
  | { kind: 'unknown'; name: string };

function namesOf(command: SlashCommand): string[] {
  return [command.name, ...(command.aliases ?? [])];
}

/** Rejects a name or alias used twice on one surface; surfaces apart may share it. */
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

/**
 * Builds the registry from the handler arrays of separate modules.
 * @param groups - command arrays, registered in order.
 * @returns the registry.
 * @throws Error when two commands share a name or alias on one surface.
 */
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

/**
 * Decides what sending this text does on a surface.
 * @param registry - the commands.
 * @param input - the composer text.
 * @param surface - where it is sent from.
 * @returns a message to post, a command to run, or an unknown command (neither is done).
 */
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

/**
 * The notice for a command that does not exist on this surface.
 * @param name - the typed name, without the '/'.
 * @returns the card.
 */
export function unknownCommandNotice(name: string): NoticeCard {
  return { title: `Unknown command /${name} - type /help`, tone: 'error' };
}
