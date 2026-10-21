import { loadAgentMessagesFixture } from '@magnet/api-contract/fixtures';
import { describe, expect, it } from 'vitest';

describe('agent_message contract fixtures', () => {
  it('parse as the item shape platform-api returns', () => {
    const item = loadAgentMessagesFixture('history-item.json');
    expect(Object.keys(item).sort()).toEqual(
      [
        'type',
        'id',
        'thread_id',
        'sender_agent_id',
        'recipient_agent_id',
        'correlation_id',
        'hop',
        'text',
        'created_at',
      ].sort(),
    );
  });
});
