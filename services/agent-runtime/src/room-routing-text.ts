const FENCE_PATTERN = /^\s*(`{3,}|~{3,})(.*)$/;
const FENCE_OPEN_PATTERN = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/;
const BLOCK_QUOTE_PATTERN = /^\s*>/;
const INLINE_CODE_PATTERN = /(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;
const BACKTICK = '`';

function fenceOpen(line: string): string | undefined {
  const [, run, rest] = FENCE_OPEN_PATTERN.exec(line) ?? [];
  if (run === undefined) return undefined;
  return run.startsWith(BACKTICK) && (rest ?? '').includes(BACKTICK) ? undefined : run;
}

function closesFence(line: string, open: string): boolean {
  const [, run, rest] = FENCE_PATTERN.exec(line) ?? [];
  if (run === undefined || (rest ?? '').trim() !== '') return false;
  return run[0] === open[0] && run.length >= open.length;
}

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

export function stripQuotedText(text: string): string {
  return blankBlocks(text).replace(INLINE_CODE_PATTERN, ' ');
}
