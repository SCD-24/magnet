/** Simple line diff of approved text against proposed text. Pure; no dependency. */

/** Which side a line is on. */
export type DiffKind = 'same' | 'added' | 'removed';

/** One line of the diff. */
export interface DiffLine {
  readonly kind: DiffKind;
  readonly text: string;
}

function toLines(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

/** Table where cell [i][j] is the common length of a[i..] and b[j..]. */
function commonLengths(a: readonly string[], b: readonly string[]): number[][] {
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  return lcs;
}

/**
 * Diff two texts line by line using the longest common subsequence.
 * A changed line shows as its removal followed by its addition.
 * @param approved - the text already approved.
 * @param proposed - the text now proposed.
 * @returns the lines in order, each marked same, added or removed.
 */
export function lineDiff(approved: string, proposed: string): DiffLine[] {
  const a = toLines(approved);
  const b = toLines(proposed);
  const lcs = commonLengths(a, b);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ kind: 'removed', text: a[i] });
      i += 1;
    } else {
      out.push({ kind: 'added', text: b[j] });
      j += 1;
    }
  }
  for (; i < a.length; i += 1) out.push({ kind: 'removed', text: a[i] });
  for (; j < b.length; j += 1) out.push({ kind: 'added', text: b[j] });
  return out;
}
