export interface CallShape {
  readonly tool: string;
  readonly program?: string | undefined;
  readonly subcommand?: string | undefined;
  readonly names: readonly string[];
}

export type KeyLevel = 'tool' | 'program' | 'subcommand' | 'shape';

export const KEY_LEVELS: readonly KeyLevel[] = ['tool', 'program', 'subcommand', 'shape'];

const SEP = '\u001f';
const NAME_SEP = ',';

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

export function levelOf(key: string): KeyLevel {
  return KEY_LEVELS[key.split(SEP).length - 1] ?? 'tool';
}

export function ladder(shape: CallShape): string[] {
  return [...KEY_LEVELS]
    .reverse()
    .map((level) => keyAt(shape, level))
    .filter((key): key is string => key !== undefined);
}

export function parents(key: string): string[] {
  const segments = key.split(SEP);
  const out: string[] = [];
  for (let n = segments.length - 1; n >= 1; n -= 1) {
    const prefix = segments.slice(0, n);
    if (prefix[n - 1] !== '') out.push(prefix.join(SEP));
  }
  return out;
}
