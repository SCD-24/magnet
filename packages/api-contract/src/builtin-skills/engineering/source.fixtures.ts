import { readFileSync } from 'node:fs';

/** SHA-256 of `sources/engineering-skills.md` as supplied; pins the fixture bytes. */
export const ENGINEERING_SOURCE_SHA256 =
  'a8bfda1975eaaedcc60b4d5bdc393a6ad0f159a53f092349a7d8021df21ed69e';

/** One skill parsed from the engineering source document. Test-only. */
export interface SourceSkill {
  /** Name from the `<!-- skill: <name> -->` marker. */
  name: string;
  /** The one-line `description:` from the frontmatter. */
  description: string;
  /** Body text between the frontmatter and the next stop line, blank lines trimmed at both ends. */
  body: string;
}

const MARKER = /^<!-- skill: (.+) -->$/;
const MARKER_PREFIX = '<!-- skill: ';
const DESCRIPTION_PREFIX = 'description: ';
const DESCRIPTION_LINE_OFFSET = 3;
const BODY_LINE_OFFSET = 5;

/** Whether a line ends a skill body: the next marker, a `---` rule, or a part or appendix heading. */
function isBodyStop(line: string): boolean {
  return (
    line.startsWith(MARKER_PREFIX) ||
    line === '---' ||
    line.startsWith('# Part ') ||
    line.startsWith('# Appendix')
  );
}

/** Lines from `start` up to, not including, the first stop line. */
function bodyLinesFrom(lines: string[], start: number): string[] {
  const stop = lines.findIndex((line, i) => i >= start && isBodyStop(line));
  return lines.slice(start, stop === -1 ? lines.length : stop);
}

/** Joins lines after dropping blank lines from both ends. */
function trimBlankLines(lines: string[]): string {
  let first = 0;
  let last = lines.length;
  while (first < last && lines[first].trim() === '') first++;
  while (last > first && lines[last - 1].trim() === '') last--;
  return lines.slice(first, last).join('\n');
}

/** Builds one skill from the marker at `index`, reading its frontmatter and body. */
function skillAt(lines: string[], index: number, name: string): SourceSkill {
  return {
    name,
    description: lines[index + DESCRIPTION_LINE_OFFSET].slice(DESCRIPTION_PREFIX.length),
    body: trimBlankLines(bodyLinesFrom(lines, index + BODY_LINE_OFFSET)),
  };
}

/** The raw text of `sources/engineering-skills.md`, exactly as stored. */
export function engineeringSourceText(): string {
  return readFileSync(new URL('../sources/engineering-skills.md', import.meta.url), 'utf8');
}

/** Every skill in the engineering source document, in document order. The intro and appendix are not skills. */
export function engineeringSource(): SourceSkill[] {
  const lines = engineeringSourceText().split('\n');
  const skills: SourceSkill[] = [];
  lines.forEach((line, index) => {
    const marker = MARKER.exec(line);
    if (marker) skills.push(skillAt(lines, index, marker[1]));
  });
  return skills;
}
