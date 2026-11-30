import type { CommandArgs } from './types';

const COMMAND = /^\/(?<name>\S*)(?<rest>[\s\S]*)$/;
const LEADING_HANDLE = /^@(?<handle>[a-z0-9-]+)(?=\s|$)/i;
const ESCAPE = '//';

/** Composer text read as either a message to post or a command to run. */
export type ParsedInput =
  | { kind: 'message'; text: string }
  /** `name` is lower case and without the '/'; empty for a lone '/'. */
  | { kind: 'command'; name: string; args: CommandArgs };

function parseArgs(rest: string): CommandArgs {
  const raw = rest.trim();
  const match = LEADING_HANDLE.exec(raw);
  const handle = match?.groups?.handle;
  if (!match || handle === undefined) return { text: raw, raw };
  return { handle, text: raw.slice(match[0].length).trim(), raw };
}

/**
 * Reads composer text. A '/' first makes it a command; '//' escapes it and posts one literal '/'.
 * @param input - the text as it would be sent.
 * @returns the message to post, or the command name and its arguments.
 */
export function parseInput(input: string): ParsedInput {
  if (input.startsWith(ESCAPE)) return { kind: 'message', text: input.slice(1) };
  const groups = COMMAND.exec(input)?.groups;
  if (!groups) return { kind: 'message', text: input };
  const { name = '', rest = '' } = groups;
  return { kind: 'command', name: name.toLowerCase(), args: parseArgs(rest) };
}
