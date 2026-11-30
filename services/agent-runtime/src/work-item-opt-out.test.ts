import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import type { AgentsClient } from './routing.js';
import { recipientOptedOut } from './work-item-opt-out.js';

const lookup = (
  answer: () => Promise<{ id: string; definitionVersion?: string; tools?: { toolId: string }[] }>,
) => ({
  agents: { getAgent: answer } as unknown as AgentsClient,
});
const check = (deps: ReturnType<typeof lookup>) => recipientOptedOut(deps, 'U1', 'A1');

describe('recipientOptedOut', () => {
  it('is true for a tool list without work_item, an empty one included', async () => {
    expect(
      await check(lookup(() => Promise.resolve({ id: 'A1', tools: [{ toolId: 'memory' }] }))),
    ).toBe(true);
    expect(await check(lookup(() => Promise.resolve({ id: 'A1', tools: [] })))).toBe(true);
  });

  it('is false when work_item is in the list, whatever else is', async () => {
    const tools = [{ toolId: 'memory' }, { toolId: 'work_item' }];
    expect(await check(lookup(() => Promise.resolve({ id: 'A1', tools })))).toBe(false);
  });

  it('is false when the registry reports no tools (it is not an opt-out)', async () => {
    expect(await check(lookup(() => Promise.resolve({ id: 'A1' })))).toBe(false);
  });

  it('is false for an agent with no active definition, so no_active_version stays the reason', async () => {
    const none = () => Promise.resolve({ id: 'A1', definitionVersion: '', tools: [] });
    expect(await check(lookup(none))).toBe(false);
  });

  it('is true for an empty tool list of an active definition', async () => {
    const empty = () => Promise.resolve({ id: 'A1', definitionVersion: '3', tools: [] });
    expect(await check(lookup(empty))).toBe(true);
  });

  it('is false for an agent the registry does not know (the wake path skips it as before)', async () => {
    const notFound = () => Promise.reject(new ConnectError('gone', Code.NotFound));
    expect(await check(lookup(notFound))).toBe(false);
  });

  it('throws any other lookup error, so the event is retried', async () => {
    const down = () => Promise.reject(new ConnectError('down', Code.Unavailable));
    await expect(check(lookup(down))).rejects.toThrow('down');
  });
});
