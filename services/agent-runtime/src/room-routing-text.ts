/** A fence line: optional indent, then a run of three or more backticks or tildes. */
const FENCE_PATTERN = /^\s*(`{3,}|~{3,})(.*)$/;
/** A fence-opening line: a fence line that may start with a list marker (-, *, +, 1. or 1)) and a space. */
const FENCE_OPEN_PATTERN = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/;
/** A block-quote line: its first non-space character is >. */
const BLOCK_QUOTE_PATTERN = /^\s*>/;
/** An inline code span: a backtick run, then text on the same line, then a run of the same length. */
const INLINE_CODE_PATTERN = /(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;
const BACKTICK = '`';

/** The fence run a line opens, or undefined (a backtick run followed by a backtick is inline code). */
function fenceOpen(line: string): string | undefined {
  const [, run, rest] = FENCE_OPEN_PATTERN.exec(line) ?? [];
  if (run === undefined) return undefined;
  return run.startsWith(BACKTICK) && (rest ?? '').includes(BACKTICK) ? undefined : run;
}

/** Whether a line closes the fence `open`: the same character, at least as long, nothing after. */
function closesFence(line: string, open: string): boolean {
  const [, run, rest] = FENCE_PATTERN.exec(line) ?? [];
  if (run === undefined || (rest ?? '').trim() !== '') return false;
  return run[0] === open[0] && run.length >= open.length;
}

/** Blank fenced code blocks (an unterminated fence runs to the end) and block-quote lines. */
function blankBlocks(text: string): string {
  let fence: string | undefined;
  const lines = text.split('\n').map((line) => {
    if (fence !== undefined) {
      if (closesFence(line, fence)) fence = undefined;
      return '';
    }
    fence = fenceOpen(line);
    return fence !== undefined || BLOCK_QUOTE_PATTERN.test(line) ? '' : line;
  });
  return lines.join('\n');
}

/**
 * Remove the quoted and code parts of a markdown text, so mentions in them are not read as
 * mentions: fenced code blocks (``` or ~~~; an unterminated fence runs to the end of the text) and
 * block-quote lines become empty lines, and each inline code span becomes one space.
 * @param text - the markdown text.
 * @returns the text with only its plain parts left.
 */
export function stripQuotedText(text: string): string {
  return blankBlocks(text).replace(INLINE_CODE_PATTERN, ' ');
}
