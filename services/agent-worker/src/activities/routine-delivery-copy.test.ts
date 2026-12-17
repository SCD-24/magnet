import { describe, expect, it, vi } from 'vitest';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { NO_REPLY_SENTINEL } from './prompt-context.js';
import { NO_UPDATE_MARKER } from './routine-delivery-block.js';
import { writeDeliveredCopy } from './routine-delivery-copy.js';
import { base } from './step-harness.js';

const routine = { kind: 'chat', threadId: 'th1', routineId: 'r1', routineName: 'Digest' };
const chat = {
  ...base,
  context: { ...base.context, routineDelivery: routine },
} as RunAgentStepInput;

function fakeClient() {
  const query = vi.fn(async () => ({ rows: [] }));
  return { client: { query } as unknown as pg.PoolClient, query };
}

describe('writeDeliveredCopy', () => {
  it.each([
    NO_UPDATE_MARKER,
    `Nothing new.\n${NO_UPDATE_MARKER}\n  \n`,
    NO_REPLY_SENTINEL,
    `  ${NO_REPLY_SENTINEL} \n`,
  ])(
    'writes no delivered copy for a NO_UPDATE last line or a whole NO_REPLY reply: %j',
    async (text) => {
      const { client, query } = fakeClient();
      await writeDeliveredCopy(client, chat, { text, replyId: 'rep1' }, 'del1', {
        taint: [],
        origin: [],
        taintComplete: false,
      });
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each([
    'NO_UPDATE yet',
    'NO_REPLY yet',
    'NO_REPLY\nbut one thing changed',
    `Nothing new.\n${NO_REPLY_SENTINEL}\n  \n`,
  ])('writes a delivered copy when the last line is not exactly a marker: %j', async (text) => {
    const { client, query } = fakeClient();
    await writeDeliveredCopy(client, chat, { text, replyId: 'rep1' }, 'del1', {
      taint: [],
      origin: [],
      taintComplete: false,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });
});
