import { createAppRegistry } from './allCommands';
import type { Surface } from './types';

const SHARED_HEAD = ['copy', 'export', 'stop', 'status', 'attach', 'files'];
const AGENT = [
  'model',
  'memory',
  'skills',
  'tools',
  'permissions',
  'delegates',
  'profile',
  'computer',
  'schedule',
  'usage',
  'approvals',
  'brain',
];
const ROOM = ['invite', 'remove', 'members', 'lead', 'rename', 'archive', 'pause', 'resume'];
const THREAD_HEAD = ['compact', 'context', 'btw'];
const CHAT_THREAD = ['resume', 'rename', 'archive', 'goal', 'fork', 'rewind'];
const SETTINGS = ['effort', 'feedback'];
const APP = ['settings', 'keys', 'logout', 'theme'];

const registry = createAppRegistry(() => ({ theme: 'auto', setTheme: jest.fn() }));

describe('the app command registry', () => {
  it.each<[Surface, string[]]>([
    [
      'chat',
      [
        'help',
        'new',
        ...SHARED_HEAD,
        ...AGENT,
        ...THREAD_HEAD,
        ...CHAT_THREAD,
        ...SETTINGS,
        ...APP,
      ],
    ],
    [
      'room',
      ['help', ...SHARED_HEAD, ...AGENT, ...ROOM, ...THREAD_HEAD, 'goal', ...SETTINGS, ...APP],
    ],
  ])('offers every %s command, in /help order', (surface, names) => {
    expect(registry.list(surface).map((command) => command.name)).toEqual(names);
  });

  it.each<[Surface, string[]]>([
    ['chat', ['memory', 'btw', 'rename', 'goal', 'feedback']],
    ['room', ['memory', 'rename', 'btw', 'goal', 'feedback']],
  ])('marks exactly the %s commands that take free text', (surface, names) => {
    const marked = registry.list(surface).filter((command) => command.freeText !== undefined);
    expect(marked.map((command) => command.name)).toEqual(names);
  });

  it.each([
    ['add the build is slow', true],
    ['ADD', true],
    ['', false],
    ['list', false],
    ['forget 2', false],
    ['address', false],
  ])('takes free text for /memory "%s": %s', (text, expected) => {
    const memory = registry.list('chat').find((command) => command.name === 'memory');
    const takes = memory?.freeText;
    expect(typeof takes === 'function' && takes({ text, raw: text })).toBe(expected);
  });

  it.each<Surface>(['chat', 'room'])(
    'highlights a fully typed %s name or alias first, so Enter runs it',
    (surface) => {
      for (const command of registry.list(surface)) {
        for (const name of [command.name, ...(command.aliases ?? [])]) {
          expect(registry.match(name, surface)[0]?.name).toBe(command.name);
        }
      }
    },
  );
});
