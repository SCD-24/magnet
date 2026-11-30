import { ApiError } from '../../api';
import { ADA, BOB, setup } from './agentCommands-harness';

function memory(id: string) {
  return { id, kind: 'fact', content: `about ${id}`, trust: 'trusted' };
}

function memoryApi(...ids: string[]) {
  return {
    list: jest.fn().mockResolvedValue({ items: ids.map(memory) }),
    create: jest.fn().mockResolvedValue(memory('new')),
    remove: jest.fn().mockResolvedValue(undefined),
  };
}

describe('/memory', () => {
  it('lists numbered memories and pages with the next token', async () => {
    const memories = memoryApi('x');
    memories.list.mockResolvedValueOnce({ items: [memory('a')], nextPageToken: 'p2' });
    const { send, last, press } = setup({ memories });
    await send('/memory');
    expect(last().items?.[0]?.label).toBe('1. about a');
    await press(last());
    expect(memories.list).toHaveBeenLastCalledWith(ADA.id, { limit: 20, pageToken: 'p2' });
    expect(last().items?.[0]?.label).toBe('2. about x');
  });

  it('forgets the memory a number was shown with, even after the list changed', async () => {
    const memories = memoryApi('a', 'b');
    const { send, last, press } = setup({ memories });
    await send('/memory list');
    memories.list.mockResolvedValue({ items: [memory('c'), memory('a'), memory('b')] });
    await send('/memory list');
    expect(last().items?.map((item) => item.label)).toEqual([
      '3. about c',
      '1. about a',
      '2. about b',
    ]);
    await send('/memory forget 2');
    expect(memories.remove).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ title: 'Forget memory 2?', body: 'about b' });
    await press(last());
    expect(memories.remove).toHaveBeenCalledWith(ADA.id, 'b');
    expect(last()).toMatchObject({ title: 'Forgot memory 2', body: 'about b' });
  });

  it('a stale confirm card deletes only its own memory, once', async () => {
    const memories = memoryApi('a', 'b');
    const { send, last, press } = setup({ memories });
    await send('/memory list');
    await send('/memory forget 1');
    const stale = last();
    await send('/memory forget 2');
    await press(stale);
    await press(stale);
    expect(memories.remove).toHaveBeenCalledTimes(1);
    expect(memories.remove).toHaveBeenCalledWith(ADA.id, 'a');
  });

  it.each(['1', '0', 'a', ''])('forgets nothing for "%s" before a list', async (typed) => {
    const memories = memoryApi('a');
    const { send, last } = setup({ memories });
    await send(`/memory forget ${typed}`);
    expect(memories.remove).not.toHaveBeenCalled();
    expect(last().tone).toBe('error');
  });

  it("does not use one agent's numbers for another", async () => {
    const memories = memoryApi('a');
    const { send } = setup({ memories }, [ADA, BOB]);
    await send('/memory @ada list');
    await send('/memory @bob forget 1');
    expect(memories.remove).not.toHaveBeenCalled();
  });

  it.each([
    [new ApiError(404, 'not_found', 'not_found'), 'Memory 1 is already gone'],
    [new ApiError(503, 'unknown', 'memory_unavailable'), 'Could not forget the memory'],
  ])('shows a failed delete', async (error, title) => {
    const memories = memoryApi('a');
    memories.remove.mockRejectedValue(error);
    const { send, last, press } = setup({ memories });
    await send('/memory');
    await send('/memory forget 1');
    await press(last());
    expect(last()).toMatchObject({ title, tone: 'error' });
  });

  it('adds free text as a fact', async () => {
    const memories = memoryApi();
    const { send, last } = setup({ memories });
    await send('/memory add @bob likes tea\nand cake');
    expect(memories.create).toHaveBeenCalledWith(ADA.id, {
      kind: 'fact',
      content: '@bob likes tea\nand cake',
    });
    expect(last().title).toBe('Memory added to @ada');
  });

  it('explains blank text, the limit and unknown actions', async () => {
    const memories = memoryApi();
    memories.create.mockRejectedValue(new ApiError(409, 'conflict', 'memory_limit_reached'));
    const { send, last } = setup({ memories });
    await send('/memory add');
    expect(memories.create).not.toHaveBeenCalled();
    await send('/memory add one more');
    expect(last().body).toContain('Forget one first');
    await send('/memory constructor');
    expect(last().title).toBe('Unknown memory action constructor');
  });
});
