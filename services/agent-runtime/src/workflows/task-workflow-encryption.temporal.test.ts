import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

// #906: with TEMPORAL_PAYLOAD_KEY the history Temporal stores holds no task text, the workflow still
// runs and replays, and a plain (unencrypted) signal, as policy-guard sends, is still accepted.
const SECRET = 'the secret launch plan';
const KEY = `k1:${randomBytes(32).toString('base64')}`;

interface HistoryEvent {
  [type: string]: unknown;
}

/** Every payload of a history, as the server stores it. */
function payloads(history: unknown): { metadata?: Record<string, unknown>; data?: unknown }[] {
  const found: { metadata?: Record<string, unknown>; data?: unknown }[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if ('metadata' in record && 'data' in record) found.push(record);
      Object.values(record).forEach(walk);
    }
  };
  walk((history as { events?: HistoryEvent[] }).events);
  return found;
}

/** Bytes of a stored value: protobuf bytes arrive as Uint8Array, JSON history as base64. */
const bytes = (v: unknown): Buffer =>
  typeof v === 'string'
    ? Buffer.from(v, 'base64')
    : Buffer.from((v as Uint8Array | undefined) ?? []);

const encodingOf = (p: { metadata?: Record<string, unknown> }): string =>
  bytes(p.metadata?.['encoding']).toString();

describe.skipIf(!temporalEnabled)('taskWorkflow with payload encryption', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ payloadKey: KEY });
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);

  it(
    'stores no plaintext task text, runs to the end and replays',
    async () => {
      const handle = await h.start(false, { userText: SECRET });
      await handle.result();
      // The workflow input reached the (decoding) activity side intact.
      expect(h.calls).toContain('buildContext');
      const history = await handle.fetchHistory();
      const all = payloads(history);
      expect(all.length).toBeGreaterThan(0);
      for (const p of all) expect(bytes(p.data).toString('latin1')).not.toContain(SECRET);
      expect(JSON.stringify(history)).not.toContain(SECRET);
      expect(all.every((p) => encodingOf(p) === 'binary/encrypted')).toBe(true);
      await expect(h.replay(history)).resolves.toBeUndefined();
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'still accepts a plain json/plain approvalResolved signal, as policy-guard sends it',
    async () => {
      h.step.impl = (i) =>
        Promise.resolve(
          i.resume === undefined
            ? {
                kind: 'awaiting_approval',
                approvalIds: ['AP'],
                state: { messages: [], pending: [] },
              }
            : { kind: 'replied', replyEventId: 'R' },
        );
      const handle = await h.start();
      await h.signalPlain(handle.workflowId, 'approvalResolved', {
        approvalId: 'AP',
        approved: true,
      });
      await expect(handle.result()).resolves.toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );
});
