import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SerializationContext } from '@temporalio/common';
import { describe, expect, it } from 'vitest';
import { AAD_METADATA, AAD_WORKFLOW_V1, workflowAad } from './temporal-aad.js';
import { AesGcmPayloadCodec, ENCRYPTED_ENCODING, KEY_ID_METADATA } from './temporal-codec.js';

const keyValue = (id = 'k1'): string => `${id}:${randomBytes(32).toString('base64')}`;

const jsonPayload = (text: string) => ({
  metadata: { encoding: Buffer.from('json/plain') },
  data: Buffer.from(text),
});

describe('workflow-bound payloads: AAD magnet/v1|namespace|workflowId (#946 step 6)', () => {
  const wf = (workflowId: string, namespace = 'magnet'): SerializationContext => ({
    type: 'workflow',
    namespace,
    workflowId,
  });
  const meta = (
    p: { metadata?: Record<string, Uint8Array> | null },
    k: string,
  ): string | undefined =>
    p.metadata?.[k] === undefined ? undefined : Buffer.from(p.metadata[k] ?? []).toString();
  const text = (p: { data?: Uint8Array | null }): string => Buffer.from(p.data ?? []).toString();

  it('builds the AAD from the namespace and workflow id only', () => {
    expect(workflowAad(wf('task-T1'))?.toString()).toBe('magnet/v1|magnet|task-T1');
    const activity: SerializationContext = {
      type: 'activity',
      namespace: 'magnet',
      workflowId: 'task-T1',
      activityId: 'a1',
      isLocal: false,
    };
    // An activity retried or rescheduled gets another activityId or isLocal: they must not matter.
    expect(workflowAad(activity)).toEqual(
      workflowAad({ ...activity, activityId: 'a2', isLocal: true }),
    );
    expect(workflowAad(activity)?.toString()).toBe('magnet/v1|magnet|task-T1');
  });

  it('builds none for no context, a Nexus context, or an activity or workflow without an id', () => {
    expect(workflowAad(undefined)).toBeUndefined();
    expect(
      workflowAad({ type: 'nexus', endpoint: 'e', service: 's', operation: 'o' }),
    ).toBeUndefined();
    expect(workflowAad({ type: 'activity', namespace: 'magnet', isLocal: false })).toBeUndefined();
    expect(workflowAad(wf(''))).toBeUndefined();
  });

  it('marks a bound payload and decodes it only under the same namespace and workflow', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const [enc] = await codec.encode([jsonPayload('secret')], wf('task-T1'));
    expect(meta(enc ?? {}, AAD_METADATA)).toBe(AAD_WORKFLOW_V1);
    expect(meta(enc ?? {}, 'encoding')).toBe(ENCRYPTED_ENCODING);
    const [dec] = await codec.decode([enc ?? {}], wf('task-T1'));
    expect(text(dec ?? {})).toBe('secret');
    for (const other of [wf('task-T2'), wf('task-T1', 'other')]) {
      await expect(codec.decode([enc ?? {}], other)).rejects.toThrow();
    }
  });

  it('refuses a bound payload decoded without a workflow, and an unknown marker value', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const [enc] = await codec.encode([jsonPayload('secret')], wf('task-T1'));
    await expect(codec.decode([enc ?? {}])).rejects.toThrow(/bound to a workflow/);
    await expect(
      codec.decode([enc ?? {}], { type: 'activity', namespace: 'magnet', isLocal: false }),
    ).rejects.toThrow(/bound to a workflow/);
    const odd = { ...enc, metadata: { ...enc?.metadata, [AAD_METADATA]: Buffer.from('wf-v2') } };
    await expect(codec.decode([odd], wf('task-T1'))).rejects.toThrow(/unknown encryption-aad/);
  });

  it('keeps decoding unbound payloads under any context, and encodes unbound without one', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const [unbound] = await codec.encode([jsonPayload('old')]);
    expect(meta(unbound ?? {}, AAD_METADATA)).toBeUndefined();
    const [dec] = await codec.decode([unbound ?? {}], wf('task-T9'));
    expect(text(dec ?? {})).toBe('old');
  });

  it('does not accept a stripped marker on a bound ciphertext (the tag covers the AAD)', async () => {
    const codec = new AesGcmPayloadCodec(keyValue());
    const [enc] = await codec.encode([jsonPayload('secret')], wf('task-T1'));
    const metadata = { ...enc?.metadata };
    delete metadata[AAD_METADATA];
    await expect(codec.decode([{ ...enc, metadata }], wf('task-T1'))).rejects.toThrow();
  });

  it('decrypts the workflow-bound payload policy-guard (Rust) wrote: test vector shared with its unit test', async () => {
    const hex = readFileSync(
      new URL(
        '../../../services/policy-guard/src/clients/payload_codec_wf_kat.hex',
        import.meta.url,
      ),
      'utf8',
    ).trim();
    const codec = new AesGcmPayloadCodec(`k1:${Buffer.alloc(32, 1).toString('base64')}`);
    const rust = {
      metadata: {
        encoding: Buffer.from(ENCRYPTED_ENCODING),
        [KEY_ID_METADATA]: Buffer.from('k1'),
        [AAD_METADATA]: Buffer.from(AAD_WORKFLOW_V1),
      },
      data: Buffer.from(hex, 'hex'),
    };
    const [plain] = await codec.decode([rust], wf('task-T1'));
    expect(text(plain ?? {})).toBe('{"a":1}');
    await expect(codec.decode([rust], wf('task-T2'))).rejects.toThrow();
  });
});
