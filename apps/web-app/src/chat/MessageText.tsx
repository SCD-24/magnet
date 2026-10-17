import { Fragment, type ReactNode } from 'react';

/** Props of MessageText. */
export interface MessageTextProps {
  /** Plain message text; backtick `code` and ``` fences are the only markup. */
  text: string;
}

type Segment = { kind: 'text' | 'block'; value: string };

const FENCE = /```[^\n`]*\n?([\s\S]*?)```/g;
const INLINE = /(?<!`)`([^`\n]+)`(?!`)/g;
const LEADING_NEWLINE = /^\r?\n/;
const TRAILING_NEWLINE = /\r?\n$/;

function splitFences(text: string): Segment[] {
  const segments: Segment[] = [];
  let last = 0;
  for (const match of text.matchAll(FENCE)) {
    segments.push({ kind: 'text', value: text.slice(last, match.index) });
    segments.push({ kind: 'block', value: match[1].replace(TRAILING_NEWLINE, '') });
    last = match.index + match[0].length;
  }
  segments.push({ kind: 'text', value: text.slice(last) });
  return segments;
}

function inline(value: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of value.matchAll(INLINE)) {
    if (match.index > last) nodes.push(value.slice(last, match.index));
    nodes.push(
      <code key={match.index} className="turn-code-inline">
        {match[1]}
      </code>,
    );
    last = match.index + match[0].length;
  }
  if (last < value.length) nodes.push(value.slice(last));
  return nodes;
}

function trimAround(segments: Segment[], index: number): string {
  let value = segments[index].value;
  if (segments[index - 1]?.kind === 'block') value = value.replace(LEADING_NEWLINE, '');
  if (segments[index + 1]?.kind === 'block') value = value.replace(TRAILING_NEWLINE, '');
  return value;
}

/**
 * Renders message text, turning `inline code` and ``` fenced blocks into code elements.
 * Everything else stays plain text (never HTML), with line breaks preserved.
 * @param props - the text.
 * @returns the rendered body.
 */
export function MessageText({ text }: MessageTextProps) {
  const segments = splitFences(text);
  return (
    <Fragment>
      {segments.map((segment, index) => {
        if (segment.kind === 'block') {
          return (
            <pre key={index} className="turn-code">
              <code>{segment.value}</code>
            </pre>
          );
        }
        const value = trimAround(segments, index);
        if (value === '' && segments.length > 1) return null;
        return (
          <p key={index} className="turn-text">
            {inline(value)}
          </p>
        );
      })}
    </Fragment>
  );
}
