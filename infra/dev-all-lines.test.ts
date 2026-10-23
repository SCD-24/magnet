import { describe, expect, it } from 'vitest';
import {
  createLinePrefixer,
  missingInfra,
  parseServiceLines,
} from '../scripts/dev-all-services.mjs';

describe('missingInfra', () => {
  it('returns [] when nothing is missing', () => {
    expect(missingInfra(['postgres', 'vault'], ['vault', 'postgres', 'extra'])).toEqual([]);
  });

  it('returns the missing names in expected order', () => {
    expect(missingInfra(['postgres', 'vault', 'temporal'], ['vault'])).toEqual([
      'postgres',
      'temporal',
    ]);
    expect(missingInfra(['b', 'a'], [])).toEqual(['b', 'a']);
  });
});

describe('parseServiceLines', () => {
  it('trims and drops blank lines', () => {
    const lines = parseServiceLines('postgres\n  vault \n\ntemporal\n');
    expect(lines).toEqual(['postgres', 'vault', 'temporal']);
    expect(parseServiceLines('')).toEqual([]);
  });
});

describe('createLinePrefixer', () => {
  const setup = () => {
    const lines: string[] = [];
    return { lines, prefixer: createLinePrefixer('[svc]', (line) => lines.push(line)) };
  };

  it('buffers lines split across chunks', () => {
    const { lines, prefixer } = setup();
    prefixer.push('ab');
    expect(lines).toEqual([]);
    prefixer.push('c\nde');
    expect(lines).toEqual(['[svc] abc']);
    prefixer.push('f\ng\n');
    expect(lines).toEqual(['[svc] abc', '[svc] def', '[svc] g']);
  });

  it('strips \\r from CRLF lines', () => {
    const { lines, prefixer } = setup();
    prefixer.push('x\r\ny\r\n');
    expect(lines).toEqual(['[svc] x', '[svc] y']);
  });

  it('flushes a trailing partial line once; an empty flush is a no-op', () => {
    const { lines, prefixer } = setup();
    prefixer.flush();
    expect(lines).toEqual([]);
    prefixer.push('tail\r');
    prefixer.flush();
    prefixer.flush();
    expect(lines).toEqual(['[svc] tail']);
  });
});
