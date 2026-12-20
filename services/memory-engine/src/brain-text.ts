import type { LessonFix, LessonKind } from './brain/candidates.js';
import type { CallShape } from './brain/keys.js';

const KEY_SEP = '\u001f';
const NAME_SEP = ',';
const NAMES_SEGMENT = 3;

export interface LessonTextInput {
  readonly kind: LessonKind;
  readonly shapeKey: string;
  readonly errorClass: string | null;
  readonly fix: LessonFix;
  readonly tool: string;
  readonly program?: string | undefined;
  readonly subcommand?: string | undefined;
}

function list(names: readonly string[]): string {
  return names.join(', ');
}

function namesOfKey(shapeKey: string): string[] {
  const segment = shapeKey.split(KEY_SEP)[NAMES_SEGMENT] ?? '';
  return segment === '' ? [] : segment.split(NAME_SEP);
}

function callLabel(shape: CallShape): string {
  const head = [shape.program ?? shape.tool, shape.subcommand]
    .filter((s): s is string => s !== undefined && s !== '')
    .join(' ');
  return shape.names.length === 0 ? head : `${head} (${list(shape.names)})`;
}

function whenFails(call: string, errorClass: string | null): string {
  return errorClass === null ? `When ${call} fails` : `When ${call} fails with ${errorClass}`;
}

function fixChanges(fix: LessonFix): string {
  const changes: string[] = [];
  if (fix.added !== undefined && fix.added.length > 0) changes.push(`add ${list(fix.added)}`);
  if (fix.removed !== undefined && fix.removed.length > 0) {
    changes.push(`remove ${list(fix.removed)}`);
  }
  if (fix.subcommand !== undefined) changes.push(`use the subcommand ${fix.subcommand}`);
  return changes.length === 0 ? 'change the call shape' : changes.join(' and ');
}

function remedy(input: LessonTextInput, call: string): string {
  const when = whenFails(call, input.errorClass);
  const { fix } = input;
  switch (input.kind) {
    case 'fix':
      return `${when}, ${fixChanges(fix)}.`;
    case 'order':
      return fix.first === undefined
        ? `${when}, run the needed call first, then retry.`
        : `${when}, run ${callLabel(fix.first)} first, then retry.`;
    case 'substitute':
      return fix.substitute === undefined
        ? `${when}, use another program instead.`
        : `${when}, use ${callLabel(fix.substitute)} instead.`;
    case 'dead_end':
      return `${when}, earlier tasks did not recover from it; try a different approach.`;
    case 'cheaper':
      return `${call} has a far cheaper variant: use ${list(fix.variant ?? [])}.`;
  }
}

export function lessonText(input: LessonTextInput): string {
  const { tool, program, subcommand } = input;
  const call = callLabel({ tool, program, subcommand, names: namesOfKey(input.shapeKey) });
  return remedy(input, call);
}
