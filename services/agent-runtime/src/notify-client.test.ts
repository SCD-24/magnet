import { ApplicationFailure } from '@temporalio/workflow';
import { describe, expect, it, vi } from 'vitest';
import { checkStatus, createNotifyClient } from './notify-client.js';

const tls = { cert: Buffer.from('c'), key: Buffer.from('k'), ca: Buffer.from('a') };
const req = {
  userId: 'U',
  agentId: 'A',
  destination: { kind: 'slack' as const, conversationRef: 'C', externalUserId: 'X' },
  items: [{ kind: 'reply' as const, text: 't' }],
};

describe('checkStatus', () => {
  it('accepts 2xx', () => {
    expect(() => {
      checkStatus(204);
    }).not.toThrow();
  });

  it('treats 4xx as non-retryable', () => {
    for (const status of [403, 422]) {
      try {
        checkStatus(status);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ApplicationFailure);
        expect((error as ApplicationFailure).nonRetryable).toBe(true);
      }
    }
  });

  it('treats 5xx as a retryable error', () => {
    try {
      checkStatus(502);
      expect.unreachable();
    } catch (error) {
      expect(error).not.toBeInstanceOf(ApplicationFailure);
      expect((error as Error).message).toBe('notify_failed_502');
    }
  });
});

describe('createNotifyClient', () => {
  it('posts the JSON body with tls', async () => {
    const transport = vi.fn().mockResolvedValue(200);
    await createNotifyClient({ url: 'https://gw/internal/notify', tls }, transport)(req);
    expect(transport).toHaveBeenCalledWith('https://gw/internal/notify', JSON.stringify(req), tls);
  });

  it('propagates network errors', async () => {
    const transport = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    await expect(createNotifyClient({ url: 'https://gw', tls }, transport)(req)).rejects.toThrow(
      'ECONNRESET',
    );
  });
});
