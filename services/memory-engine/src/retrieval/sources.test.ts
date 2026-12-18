import { describe, expect, it } from 'vitest';
import { loadSource, turnTaint } from './sources.js';
import type { Db, SourceDocument } from './sources.js';

/** A client whose one statement answers one turn row (or none). */
function turnClient(row: Record<string, unknown> | undefined): Db {
  const query = () => Promise.resolve({ rows: row === undefined ? [] : [row] });
  return { query } as unknown as Db;
}

const turn = (taint: string[], taintComplete: boolean | null | undefined) => ({
  agent_id: 'agent',
  thread_id: 'thread',
  role: 'user',
  content: 'hello',
  taint,
  ...(taintComplete === undefined ? {} : { taint_complete: taintComplete }),
  created_at: new Date(0),
});

async function loaded(taint: string[], taintComplete: boolean | null | undefined) {
  const doc = await loadSource(turnClient(turn(taint, taintComplete)), 'turn', 'id');
  return doc as SourceDocument;
}

describe('the taint of an indexed turn', () => {
  it('is trusted and clean when its labels are complete and empty', async () => {
    expect(await loaded([], true)).toMatchObject({ trust: 'trusted', taint: [] });
  });

  it.each([
    ['false', false],
    ['null (a row from before the column)', null],
    ['absent', undefined],
  ])(
    'is untrusted and tainted `web` when taint_complete is %s and its labels are empty',
    async (_name, complete) => {
      expect(await loaded([], complete)).toMatchObject({ trust: 'untrusted', taint: ['web'] });
    },
  );

  it('is untrusted and keeps its labels when it is tainted and complete', async () => {
    expect(await loaded(['web'], true)).toMatchObject({ trust: 'untrusted', taint: ['web'] });
  });

  it('is untrusted with `web` once when it is tainted and not complete', async () => {
    expect(await loaded(['web'], false)).toMatchObject({ trust: 'untrusted', taint: ['web'] });
  });

  it('keeps a label it does not know and adds `web` when it is not complete', async () => {
    expect(await loaded(['other'], false)).toMatchObject({
      trust: 'untrusted',
      taint: ['other', 'web'],
    });
  });

  it('is gone when the row does not exist', async () => {
    expect(await loadSource(turnClient(undefined), 'turn', 'id')).toBe('gone');
  });
});

describe('turnTaint', () => {
  it('returns a copy, never the stored array', () => {
    const stored = ['web'];
    expect(turnTaint(stored, true)).not.toBe(stored);
    expect(turnTaint(stored, false)).not.toBe(stored);
  });
});
