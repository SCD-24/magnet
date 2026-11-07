/** Finds addresses and commands in text as spans so the UI can mark them. Pure. */

/** What a span marks. */
export type HighlightKind = 'url' | 'host' | 'ip' | 'command';

/** A marked range: `text.slice(start, end) === text`. Spans may nest (an address inside a command). */
export interface HighlightSpan {
  readonly kind: HighlightKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Shell programs that mark a line as a command when it starts with one. */
const COMMAND_PROGRAMS = [
  'curl',
  'wget',
  'git',
  'npm',
  'pnpm',
  'yarn',
  'npx',
  'node',
  'bun',
  'pip',
  'python',
  'python3',
  'docker',
  'kubectl',
  'sudo',
  'apt',
  'apt-get',
  'brew',
  'ssh',
  'scp',
  'rsync',
  'chmod',
  'chown',
  'rm',
  'cp',
  'mv',
  'mkdir',
  'cat',
  'echo',
  'export',
  'cd',
  'ls',
  'grep',
  'sed',
  'make',
  'systemctl',
  'bash',
  'sh',
];

const COMMAND_LINE = new RegExp(
  `^[ \\t]*(?:\\$[ \\t]+)?(?:${COMMAND_PROGRAMS.join('|')})(?=\\s|$)`,
);
const FENCE = /^[ \t]*(?:```|~~~)/;
const URL_PATTERN = /\b(?:https?|ftp|ssh|wss?):\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?]/g;
const IP_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const HOST_PATTERN =
  /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|io|dev|app|ai|co|edu|gov|local|internal|lan)(?::\d{1,5})?\b/gi;

function collect(text: string, pattern: RegExp, kind: HighlightKind, taken: HighlightSpan[]): void {
  for (const m of text.matchAll(pattern)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (taken.some((s) => s.kind !== 'command' && start < s.end && end > s.start)) continue;
    taken.push({ kind, start, end, text: m[0] });
  }
}

function commandSpans(text: string): HighlightSpan[] {
  const spans: HighlightSpan[] = [];
  let offset = 0;
  let inFence = false;
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) {
      inFence = !inFence;
    } else if (line.trim() !== '' && (inFence || COMMAND_LINE.test(line))) {
      const start = offset + (line.length - line.trimStart().length);
      const body = line.trim();
      spans.push({ kind: 'command', start, end: start + body.length, text: body });
    }
    offset += line.length + 1;
  }
  return spans;
}

/**
 * Find URLs, hostnames, IP addresses and commands in text.
 * A command is a line starting with a common shell program (an optional `$ ` first)
 * or any non-empty line inside a code fence.
 * @param text - the text to read.
 * @returns spans sorted by start, then by wider span first.
 */
export function findHighlights(text: string): HighlightSpan[] {
  const spans: HighlightSpan[] = [];
  collect(text, URL_PATTERN, 'url', spans);
  collect(text, IP_PATTERN, 'ip', spans);
  collect(text, HOST_PATTERN, 'host', spans);
  spans.push(...commandSpans(text));
  return spans.sort((x, y) => x.start - y.start || y.end - x.end);
}
