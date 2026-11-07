/** Key ladder for call kinds: tool > program > subcommand > shape. Pure; no I/O. */

/** A call shape: names only, never values. Structurally the runtime-contracts CallShape. */
export interface CallShape {
  readonly tool: string;
  readonly program?: string | undefined;
  readonly subcommand?: string | undefined;
  readonly names: readonly string[];
}

/** Level of detail of a call kind, least to most specific. */
export type KeyLevel = 'tool' | 'program' | 'subcommand' | 'shape';

/** Levels in ladder order, least to most specific. */
export const KEY_LEVELS: readonly KeyLevel[] = ['tool', 'program', 'subcommand', 'shape'];

const SEP = '\u001f';
const NAME_SEP = ',';

/**
 * Key of a call shape at one level, or undefined when the shape lacks that level.
 * A key has one segment per level down to its own; the shape key always has four.
 * @param shape - the call shape.
 * @param level - the level to key at.
 * @returns the key string, or undefined.
 */
export function keyAt(shape: CallShape, level: KeyLevel): string | undefined {
  const program = shape.program ?? '';
  const subcommand = shape.subcommand ?? '';
  if (level === 'tool') return shape.tool;
  if (level === 'program') return program === '' ? undefined : [shape.tool, program].join(SEP);
  if (level === 'subcommand') {
    return subcommand === '' || program === ''
      ? undefined
      : [shape.tool, program, subcommand].join(SEP);
  }
  return [shape.tool, program, subcommand, [...shape.names].sort().join(NAME_SEP)].join(SEP);
}

/**
 * Level a key was built at.
 * @param key - a key from keyAt.
 * @returns its level.
 */
export function levelOf(key: string): KeyLevel {
  return KEY_LEVELS[key.split(SEP).length - 1] ?? 'tool';
}

/**
 * All keys of a shape, most specific first (shape, subcommand, program, tool), skipping levels
 * the shape lacks. This is the fallback order for base-rate and lesson lookup.
 * @param shape - the call shape.
 * @returns keys, most specific first.
 */
export function ladder(shape: CallShape): string[] {
  return [...KEY_LEVELS]
    .reverse()
    .map((level) => keyAt(shape, level))
    .filter((key): key is string => key !== undefined);
}

/**
 * Ancestors of a key, nearest first, excluding the key itself and empty levels.
 * @param key - a key from keyAt.
 * @returns the parent keys, e.g. a shape key yields subcommand, program, tool keys.
 */
export function parents(key: string): string[] {
  const segments = key.split(SEP);
  const out: string[] = [];
  for (let n = segments.length - 1; n >= 1; n -= 1) {
    const prefix = segments.slice(0, n);
    if (prefix[n - 1] !== '') out.push(prefix.join(SEP));
  }
  return out;
}
