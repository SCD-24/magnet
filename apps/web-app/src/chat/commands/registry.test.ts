import { createRegistry, resolveInput, unknownCommandNotice } from './registry';
import type { SlashCommand, Surface } from './types';

function make(name: string, surfaces: Surface[], aliases?: string[]): SlashCommand {
  return { name, aliases, surfaces, description: name, run: jest.fn() };
}

const help = make('help', ['room', 'chat']);
const fresh = make('new', ['chat'], ['clear']);
const invite = make('invite', ['room']);
const registry = createRegistry([help, fresh], [invite]);

describe('createRegistry', () => {
  it('lists only the surface commands, in registration order across modules', () => {
    expect(registry.list('chat')).toEqual([help, fresh]);
    expect(registry.list('room')).toEqual([help, invite]);
  });

  it('finds by name or alias, in any case, on its own surface only', () => {
    expect(registry.find('new', 'chat')).toBe(fresh);
    expect(registry.find('CLEAR', 'chat')).toBe(fresh);
    expect(registry.find('clear', 'room')).toBeUndefined();
    expect(registry.find('ne', 'chat')).toBeUndefined();
  });

  it('matches name and alias prefixes for the surface', () => {
    expect(registry.match('', 'room')).toEqual([help, invite]);
    expect(registry.match('Cl', 'chat')).toEqual([fresh]);
    expect(registry.match('in', 'chat')).toEqual([]);
  });

  it('lets surfaces that do not overlap share a name', () => {
    const room = make('resume', ['room']);
    const chat = make('resume', ['chat']);
    const shared = createRegistry([room], [chat]);
    expect(shared.find('resume', 'room')).toBe(room);
    expect(shared.find('resume', 'chat')).toBe(chat);
  });

  it.each([
    ['name', make('help', ['chat'])],
    ['alias', make('wipe', ['chat'], ['clear'])],
    ['alias taking a name', make('wipe', ['room'], ['invite'])],
  ])('rejects a duplicate %s on one surface', (_what, duplicate) => {
    expect(() => createRegistry([help, fresh, invite], [duplicate])).toThrow(/Duplicate/);
  });
});

describe('resolveInput', () => {
  it('runs a known command by alias with its arguments', () => {
    expect(resolveInput(registry, '/clear @dev now', 'chat')).toEqual({
      kind: 'command',
      command: fresh,
      args: { handle: 'dev', text: 'now', raw: '@dev now' },
    });
  });

  it('posts messages and escaped slashes', () => {
    expect(resolveInput(registry, 'hi', 'chat')).toEqual({ kind: 'message', text: 'hi' });
    expect(resolveInput(registry, '//new', 'chat')).toEqual({ kind: 'message', text: '/new' });
  });

  it.each([
    ['/nope', 'nope'],
    ['/invite @dev', 'invite'],
    ['/', ''],
  ])('reports %j as unknown in a 1:1 chat', (input, name) => {
    expect(resolveInput(registry, input, 'chat')).toEqual({ kind: 'unknown', name });
  });

  it('words the unknown command notice', () => {
    expect(unknownCommandNotice('x')).toEqual({
      title: 'Unknown command /x - type /help',
      tone: 'error',
    });
  });
});
