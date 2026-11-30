import { describe, expect, it } from 'vitest';
import { A, B, SOURCE_ATTACHMENT, route } from './room-reply-harness.js';

describe('room reply mentions: attachments', () => {
  const sourceAttachments = [SOURCE_ATTACHMENT];

  it('wakes the member with the source message references, not files the agent text names', async () => {
    const r = await route('see uploads/evil.txt and other.pdf, @a', { sourceAttachments });
    expect(r.inputs).toHaveLength(1);
    expect(r.inputs[0]?.attachments).toEqual(sourceAttachments);
  });

  it('a follow-up reply that mentions another member carries them on', async () => {
    const nextFrom = { taskId: 'T2', agentId: A, parentHop: 1 };
    const r = await route('over to @a', { next: 'and @b', nextFrom, sourceAttachments });
    expect(r.inputs.map((i) => i.ownerAgentId).sort()).toEqual([A, B].sort());
    for (const input of r.inputs) expect(input.attachments).toEqual(sourceAttachments);
  });

  it('strips source from a paste the chain inherits: only its own message may trust it', async () => {
    const paste = { ...SOURCE_ATTACHMENT, mediaType: 'text/plain', source: 'paste' as const };
    const r = await route('over to @a', { sourceAttachments: [paste] });
    expect(r.inputs[0]?.attachments).toEqual([{ ...SOURCE_ATTACHMENT, mediaType: 'text/plain' }]);
    expect(r.inputs[0]?.attachments?.[0]).not.toHaveProperty('source');
  });

  it('adds no attachments key when the source message has none', async () => {
    const r = await route('over to @a');
    expect(r.inputs[0]).not.toHaveProperty('attachments');
  });
});
