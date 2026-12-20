import { TOOL_TARGET_VALUE_MAX_LENGTH, toolTargetSchema } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { MASK_INPUT_MAX_CHARS } from './tool-mask.js';
import {
  COMMAND_MAX_CHARS,
  KEYS_MAX_CHARS,
  QUERY_MAX_CHARS,
  toolTargetOf,
  URL_MAX_CHARS,
} from './tool-target.js';

const HIDDEN = 'HIDDEN-VALUE';
const FAKE_TOKEN = ['ghp', '_', 'x'.repeat(36)].join('');
const LONG = 'a'.repeat(MASK_INPUT_MAX_CHARS * 2);

describe('toolTargetOf', () => {
  it.each(['read', 'view', 'write', 'edit', 'delete', 'delete_folder', 'create'])(
    'shows only the path of files %s',
    (action) => {
      const input = {
        path: '/notes.md',
        content: HIDDEN,
        old_string: HIDDEN,
        new_string: HIDDEN,
        edits: [{ old_string: HIDDEN, new_string: HIDDEN }],
      };
      expect(toolTargetOf(`files@1:${action}`, input)).toEqual({
        kind: 'path',
        value: '/notes.md',
      });
    },
  );

  it.each([
    ['files@1:list', { prefix: '~/repo', cursor: HIDDEN }, 'path', '~/repo'],
    [
      'files@1:move',
      { from: 'tmp/a.md', to: 'decisions/a.md' },
      'path',
      'tmp/a.md -> decisions/a.md',
    ],
    ['files@1:grep', { pattern: 'TODO', path: '/src' }, 'query', 'TODO in /src'],
    ['files@2:glob', { pattern: '**/*.ts' }, 'query', '**/*.ts'],
    ['computer@1:move', { x: 3, y: 4 }, 'point', '3,4'],
    ['computer@1:click', { button: '1', x: 3, y: 4 }, 'point', '3,4 button 1'],
    ['computer@1:click', { button: HIDDEN, x: 3, y: 4 }, 'point', '3,4'],
    ['computer@1:scroll', { direction: 'down' }, 'scroll', 'down'],
    ['computer@1:scroll', { direction: 'up', amount: 5, x: 1, y: 2 }, 'scroll', 'up 5 at 1,2'],
    ['computer@1:key', { combo: 'ctrl+l' }, 'keys', 'ctrl+l'],
    ['computer@1:type', { text: HIDDEN }, 'text_length', '12 characters'],
    ['computer@1:exec', { command: 'npm test', cwd: '~/x' }, 'command', 'npm test'],
    ['computer@1:exec_root', { command: 'apt update' }, 'command', 'apt update'],
    ['computer@1:start_program', { name: 'web', command: 'npm start' }, 'command', 'npm start'],
    ['computer@1:run_job', { name: 'b', command: 'make' }, 'command', 'make'],
    ['web_search@1:search', { query: 'weather' }, 'query', 'weather'],
  ])('summarizes %s', (toolRef, input, kind, value) => {
    expect(toolTargetOf(toolRef, input)).toEqual({ kind, value });
  });

  it.each(['web_fetch@1:fetch', 'resolve_link@1:resolve', 'computer@1:read_page'])(
    'reduces the URL of %s to scheme, host and path',
    (toolRef) => {
      const url = `https://user:${HIDDEN}@example.com:8443/a/b?q=${HIDDEN}#${HIDDEN}`;
      expect(toolTargetOf(toolRef, { url })).toEqual({
        kind: 'url',
        value: 'https://example.com:8443/a/b',
      });
    },
  );

  it.each(['data:text/plain,x', 'javascript:alert(1)', 'file:///etc/passwd', 'not a url'])(
    'has no target for the URL %s',
    (url) => {
      expect(toolTargetOf('web_fetch@1:fetch', { url })).toBeUndefined();
    },
  );

  it.each([
    'computer@1:screenshot',
    'computer@1:set_value',
    '01JABC@1:exec',
    'my_computer@1:exec',
    'computer@1:constructor',
    'constructor@1:exec',
    'computer:exec',
    'echo@1:run',
  ])('has no target for %s', (toolRef) => {
    const input = { command: 'ls', path: '/a', value: 'v', url: 'https://example.com' };
    expect(toolTargetOf(toolRef, input)).toBeUndefined();
  });

  it.each([null, undefined, 'ls', 7, [], {}, { command: 7, path: {}, x: '1', y: 2, text: 1 }])(
    'has no target for the input %j',
    (input) => {
      for (const ref of ['computer@1:exec', 'files@1:read', 'computer@1:move', 'computer@1:type']) {
        expect(toolTargetOf(ref, input)).toBeUndefined();
      }
    },
  );

  it('masks a secret in a command and in a search query URL', () => {
    const command = toolTargetOf('computer@1:exec', { command: `echo ${FAKE_TOKEN}` });
    const query = toolTargetOf('web_search@1:search', {
      query: `see https://bob:${HIDDEN}@example.com`,
    });
    expect(command?.value).toBe('echo ***');
    expect(query?.value).toBe('see https://***@example.com');
  });

  it('masks before cutting, so a secret across the boundary leaves no part', () => {
    const command = `${'a'.repeat(COMMAND_MAX_CHARS - 10)} ${FAKE_TOKEN} ${'b'.repeat(COMMAND_MAX_CHARS)}`;
    const value = toolTargetOf('computer@1:exec', { command })?.value;
    expect(value).not.toContain('ghp');
    expect(value).toBe(`${'a'.repeat(COMMAND_MAX_CHARS - 10)} ***`);
  });

  it.each([
    ['computer@1:exec', { command: LONG }, 1],
    ['web_search@1:search', { query: `q ${LONG}` }, QUERY_MAX_CHARS],
    ['web_fetch@1:fetch', { url: `https://example.com/${LONG}` }, URL_MAX_CHARS],
    ['computer@1:key', { combo: LONG }, KEYS_MAX_CHARS],
    ['files@1:read', { path: LONG }, TOOL_TARGET_VALUE_MAX_LENGTH],
    ['files@1:grep', { pattern: LONG, path: LONG }, TOOL_TARGET_VALUE_MAX_LENGTH],
  ])('keeps the value of %s bounded and valid', (toolRef, input, max) => {
    const target = toolTargetOf(toolRef, input);
    expect(toolTargetSchema.safeParse(target).success).toBe(true);
    expect(target?.value.length).toBeLessThanOrEqual(max);
    expect(target?.value).toContain('…');
  });
});
