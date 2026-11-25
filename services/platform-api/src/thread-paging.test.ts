import { describe, expect, it } from 'vitest';
import { parseHistoryPaging } from './thread-paging.js';

const CURSOR = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const parse = (query: string) => parseHistoryPaging(new URLSearchParams(query));

describe('parseHistoryPaging', () => {
  it('leaves an after / limit request to the after paging', () => {
    expect(parse('')).toBeNull();
    expect(parse(`after=${CURSOR}&limit=5`)).toBeNull();
  });

  it('reads latest and before, with 30 messages unless asked for 1..100', () => {
    expect(parse('latest=true')).toEqual({ before: null, messages: 30 });
    expect(parse(`before=${CURSOR}&messages=100`)).toEqual({ before: CURSOR, messages: 100 });
    expect(parse('latest=true&messages=1')).toEqual({ before: null, messages: 1 });
  });

  it('refuses bad values with their code', () => {
    expect(parse('latest=yes')).toBe('invalid_latest');
    expect(parse('before=x')).toBe('invalid_before');
    for (const n of ['0', '101', '1.5', 'x', '']) {
      expect(parse(`latest=true&messages=${n}`)).toBe('invalid_messages');
    }
  });

  it('refuses mixed cursors', () => {
    for (const query of [
      `latest=true&after=${CURSOR}`,
      `before=${CURSOR}&after=${CURSOR}`,
      `latest=true&before=${CURSOR}`,
      `before=${CURSOR}&limit=5`,
      'messages=5',
    ]) {
      expect(parse(query)).toBe('mixed_cursors');
    }
  });
});
