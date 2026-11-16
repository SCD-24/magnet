import { describe, expect, it } from 'vitest';
import type { GateScope } from '../guard/gate-mode.js';
import type { ToolResultBlock } from './tools.js';
import { taintFiles } from './untrusted-output.js';

const gate: GateScope = { gateEnforced: () => Promise.resolve(false) };
const settled = {
  result: { type: 'tool_result', toolUseId: 't', content: 'x' } as ToolResultBlock,
};
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const OK = bytes({ ok: true });
const NOT_FOUND = bytes({ error: 'edit_not_found', message: '3: line' });
const AMBIGUOUS = bytes({ error: 'edit_ambiguous', message: 'line' });
const OTHER_ERROR = bytes({ error: 'not_found' });

/** The taint `taintFiles` leaves on a files@1 call of `action` with `input` and runtime result `res`. */
async function taintOf(action: string, input: unknown, res: Uint8Array) {
  const a = { tool: { toolRef: `files@1:${action}`, action }, call: { input } };
  const out = await taintFiles(settled, a, { result: res }, gate);
  return 'result' in out ? out.result.taint : undefined;
}

describe('files@1 home paths', () => {
  it.each([
    ['read', { path: '~/a.txt' }],
    ['list', { prefix: '~/' }],
    ['grep', { path: '~/src', pattern: 'x' }],
    ['glob', { path: '~/', pattern: '*.md' }],
  ])('taints a %s of the computer home', async (action, input) => {
    expect(await taintOf(action, input, OK)).toEqual(['web']);
  });

  it('taints an edit error that shows file lines, not a successful edit or another error', async () => {
    const edit = { path: '~/a.txt', old_string: 'x', new_string: 'y' };
    expect(await taintOf('edit', edit, NOT_FOUND)).toEqual(['web']);
    expect(await taintOf('edit', edit, AMBIGUOUS)).toEqual(['web']);
    expect(await taintOf('edit', edit, OK)).toBeUndefined();
    expect(await taintOf('edit', edit, OTHER_ERROR)).toBeUndefined();
  });

  it('does not taint an error body of a read, write or delete', async () => {
    expect(await taintOf('read', { path: '~/a.txt' }, OTHER_ERROR)).toBeUndefined();
    expect(await taintOf('write', { path: '~/a.txt', content: 'x' }, OK)).toBeUndefined();
    expect(await taintOf('delete', { path: '~/a.txt' }, OK)).toBeUndefined();
  });

  it('leaves other paths as they were', async () => {
    expect(await taintOf('read', { path: 'notes/a.txt' }, OK)).toBeUndefined();
    expect(await taintOf('read', { path: 'a~/b' }, OK)).toBeUndefined();
    expect(await taintOf('list', { prefix: '~' }, OK)).toBeUndefined();
    expect(await taintOf('read', { path: '/shared/a.txt' }, OK)).toEqual(['web']);
    expect(await taintOf('edit', { path: '/p.txt' }, OK)).toEqual(['web']);
  });
});
