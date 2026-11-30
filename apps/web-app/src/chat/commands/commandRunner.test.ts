import { commandRunner } from './commandRunner';
import { createRegistry } from './registry';
import type { SlashCommand } from './types';
import type { CommandHost } from './useCommandHost';

const FORK: SlashCommand = {
  name: 'fork',
  surfaces: ['chat'],
  description: 'Fork',
  run: jest.fn(),
};

function host(commands: SlashCommand[]) {
  const execute = jest.fn();
  const composer = { surface: 'chat' as const, registry: createRegistry(commands), execute };
  return {
    host: { composer, notices: [], dismiss: jest.fn(), announcement: '' } as CommandHost,
    execute,
  };
}

describe('commandRunner', () => {
  it('runs the registered command with the argument, as if typed', () => {
    const { host: h, execute } = host([FORK]);
    commandRunner(h, 'fork')?.('E3');
    const run = execute.mock.calls[0]?.[0];
    expect(run.resolution).toEqual({
      kind: 'command',
      command: FORK,
      args: { text: 'E3', raw: 'E3' },
    });
    expect(run.io.getText()).toBe('');
    expect(run.io.openFilePicker()).toBe(false);
  });

  it('is absent when the surface has no such command', () => {
    expect(commandRunner(host([]).host, 'fork')).toBeUndefined();
  });
});
