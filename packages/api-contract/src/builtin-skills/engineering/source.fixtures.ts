import { readFileSync } from 'node:fs';

export const ENGINEERING_SOURCE_SHA256 =
  'a8bfda1975eaaedcc60b4d5bdc393a6ad0f159a53f092349a7d8021df21ed69e';

export const TESTING_SOURCE_SHA256 =
  '65f027c38ca673f4adc2ae037ab905b3ef4708633c37025f519d2cfbd4674a3e';

export interface SourceSkill {
  name: string;
  description: string;
  body: string;
}

const MARKER = /^<!-- skill: (.+) -->$/;
const MARKER_PREFIX = '<!-- skill: ';
const DESCRIPTION_PREFIX = 'description: ';
const DESCRIPTION_LINE_OFFSET = 3;
const BODY_LINE_OFFSET = 5;

function isBodyStop(line: string): boolean {
  return (
    line.startsWith(MARKER_PREFIX) ||
    line === '---' ||
    line.startsWith('# Part ') ||
    line.startsWith('# Appendix')
  );
}

function bodyLinesFrom(lines: string[], start: number): string[] {
  const stop = lines.findIndex((line, i) => i >= start && isBodyStop(line));
  return lines.slice(start, stop === -1 ? lines.length : stop);
}

function trimBlankLines(lines: string[]): string {
  let first = 0;
  let last = lines.length;
  while (first < last && lines[first].trim() === '') first++;
  while (last > first && lines[last - 1].trim() === '') last--;
  return lines.slice(first, last).join('\n');
}

function skillAt(lines: string[], index: number, name: string): SourceSkill {
  return {
    name,
    description: lines[index + DESCRIPTION_LINE_OFFSET].slice(DESCRIPTION_PREFIX.length),
    body: trimBlankLines(bodyLinesFrom(lines, index + BODY_LINE_OFFSET)),
  };
}

function parseSource(text: string): SourceSkill[] {
  const lines = text.split('\n');
  const skills: SourceSkill[] = [];
  lines.forEach((line, index) => {
    const marker = MARKER.exec(line);
    if (marker) skills.push(skillAt(lines, index, marker[1]));
  });
  return skills;
}

export function engineeringSourceText(): string {
  return readFileSync(new URL('../sources/engineering-skills.md', import.meta.url), 'utf8');
}

export function engineeringSource(): SourceSkill[] {
  return parseSource(engineeringSourceText());
}

export function testingSourceText(): string {
  return readFileSync(new URL('../sources/testing-skills.md', import.meta.url), 'utf8');
}

export function testingSource(): SourceSkill[] {
  return parseSource(testingSourceText());
}
