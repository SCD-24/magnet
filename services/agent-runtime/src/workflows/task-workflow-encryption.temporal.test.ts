import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

const SECRET = 'the secret launch plan';
const KEY = `k1:${randomBytes(32).toString('base64')}`;

interface HistoryEvent {
  [type: string]: unknown;
}

type Payload = { metadata?: Record<string, unknown>; data?: unknown };

function payloadsOf(root: unknown): Payload[] {
  const found: Payload[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if ('metadata' in record && 'data' in record) found.push(record);
      Object.values(record).forEach(walk);
    }
  };
  walk(root);
  return found;
}

function isPatchEvent(event: HistoryEvent): boolean {
  const marker = event['markerRecordedEventAttributes'] as { markerName?: string } | undefined;
  if (marker?.markerName === 'core_patch') return true;
  const upsert = event['upsertWorkflowSearchAttributesEventAttributes'] as
    { searchAttributes?: { indexedFields?: Record<string, unknown> } } | undefined;
  const fields = Object.keys(upsert?.searchAttributes?.indexedFields ?? {});
  return fields.length === 1 && fields[0] === 'TemporalChangeVersion';
}

const PATCH_ID = /^[a-z0-9-]+-v\d+$/;

function patchIdsOf(p: Payload): unknown[] {
  const value: unknown = JSON.parse(bytes(p.data).toString());
  return Array.isArray(value) ? value : [(value as { id?: unknown }).id];
}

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
      expect(h.calls).toContain('buildContext');
      const history = await handle.fetchHistory();
      const events = (history as { events?: HistoryEvent[] }).events ?? [];
      const all = payloadsOf(events);
      expect(all.length).toBeGreaterThan(0);
      for (const p of all) expect(bytes(p.data).toString('latin1')).not.toContain(SECRET);
      expect(JSON.stringify(history)).not.toContain(SECRET);
      const written = payloadsOf(events.filter((e) => !isPatchEvent(e)));
      expect(written.length).toBeGreaterThan(0);
      expect(written.every((p) => encodingOf(p) === 'binary/encrypted')).toBe(true);
      const patchIds = payloadsOf(events.filter(isPatchEvent)).flatMap(patchIdsOf);
      expect(patchIds.length).toBeGreaterThan(0);
      for (const id of patchIds) expect(id).toMatch(PATCH_ID);
      await expect(h.replay(history, handle.workflowId)).resolves.toBeUndefined();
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
      const before = h.step.inputs.length;
      const handle = await h.start();
      await h.signalPlain(handle.workflowId, 'approvalResolved', {
        approvalId: 'AP',
        approved: true,
      });
      await expect(handle.result()).resolves.toEqual({ replyEventId: 'R' });
      expect(h.step.inputs.slice(before)).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );
});
