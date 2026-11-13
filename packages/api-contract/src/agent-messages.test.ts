import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AgentMessageItem, AgentMessageStreamFrame } from './index.js';
import {
  AGENT_MESSAGES_FIXTURES,
  listAgentMessagesFixtureFiles,
  loadAgentMessagesFixture,
  type AgentMessagesFixtureName,
} from './fixtures.js';

const names = Object.keys(AGENT_MESSAGES_FIXTURES) as AgentMessagesFixtureName[];
const EXPECTED_COUNT = 3;
const README = readFileSync(
  new URL('../fixtures/agent-messages/README.md', import.meta.url),
  'utf8',
);

describe('agent message fixtures', () => {
  it('maps every fixture on disk, exactly 3', () => {
    const onDisk = listAgentMessagesFixtureFiles();
    expect(onDisk.filter((f) => !(f in AGENT_MESSAGES_FIXTURES))).toEqual([]);
    expect(names.filter((n) => !onDisk.includes(n))).toEqual([]);
    expect(onDisk).toHaveLength(EXPECTED_COUNT);
  });

  it('loader rejects names outside the fixture map before reading', () => {
    expect(() =>
      loadAgentMessagesFixture('../../package.json' as AgentMessagesFixtureName),
    ).toThrow(/unknown agent-messages fixture/);
  });

  it.each(names)('%s parses with its mapped schema and is listed in the README', (name) => {
    expect(() => loadAgentMessagesFixture(name)).not.toThrow();
    expect(README).toContain(`\`${name}\``);
  });

  it('keeps hostile text byte-for-byte', () => {
    const item = loadAgentMessagesFixture('history-item-hostile.json');
    expect(item.text).toContain('<script>alert(1)</script>');
    expect(item.text).toContain('[x](javascript:alert(1))');
  });
});

describe('AgentMessageItem', () => {
  const valid = loadAgentMessagesFixture('history-item.json');

  it('rejects a wrong type, a negative hop and a bad timestamp', () => {
    expect(AgentMessageItem.safeParse({ ...valid, type: 'agent.reply' }).success).toBe(false);
    expect(AgentMessageItem.safeParse({ ...valid, hop: -1 }).success).toBe(false);
    expect(AgentMessageItem.safeParse({ ...valid, created_at: 'yesterday' }).success).toBe(false);
  });

  it('accepts the timestamps zod 3 datetime({ offset: true }) did', () => {
    for (const created_at of ['2020-01-01T00:00+02:00', '2020-01-01T00:00:00+0200']) {
      expect(AgentMessageItem.parse({ ...valid, created_at }).created_at).toBe(created_at);
    }
  });

  it('rejects a missing field', () => {
    const rest: Partial<AgentMessageItem> = { ...valid };
    delete rest.text;
    expect(AgentMessageItem.safeParse(rest).success).toBe(false);
  });

  it('accepts a kind and a nullable in_reply_to, and rejects an unknown kind', () => {
    expect(AgentMessageItem.parse(valid).kind).toBeUndefined();
    const result = {
      ...valid,
      kind: 'delegation_result',
      in_reply_to: '01JZ0000000000000000000A02',
    };
    expect(AgentMessageItem.parse(result)).toMatchObject({ kind: 'delegation_result' });
    expect(AgentMessageItem.safeParse({ ...valid, in_reply_to: null }).success).toBe(true);
    expect(AgentMessageItem.safeParse({ ...valid, kind: 'other' }).success).toBe(false);
  });

  it('wraps in a stream frame', () => {
    expect(AgentMessageStreamFrame.safeParse({ type: 'event', event: valid }).success).toBe(true);
    expect(AgentMessageStreamFrame.safeParse({ type: 'ready', event: valid }).success).toBe(false);
  });
});
