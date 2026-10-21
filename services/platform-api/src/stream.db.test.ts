import { AgentMessageStreamFrame } from '@magnet/api-contract';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import { nextFrame, useStreamServer } from './stream-harness.js';
import { insertAgentMessage, insertAgentPair, insertMessage } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const NO_EVENT_WAIT_MS = 300;
const SECRET = 'top secret agent text';
const databaseUrl = process.env.DATABASE_URL;
const { pool, login } = useStreamServer({ a: USER_A, b: USER_B });

describe.skipIf(databaseUrl === undefined)('stream delivery (requires DATABASE_URL)', () => {
  it('delivers a user event to that user only', async () => {
    const a = await login('a');
    const b = await login('b');
    let leaked = false;
    b.on('message', () => (leaked = true));
    const got = nextFrame(a);
    const id = await insertMessage(pool, USER_A, ulid());
    const frame = await got;
    expect(frame.type).toBe('event');
    expect(frame.event?.id).toBe(id);
    await new Promise((resolve) => setTimeout(resolve, NO_EVENT_WAIT_MS));
    expect(leaked).toBe(false);
    a.close();
    b.close();
  });

  it('sends an agent message as an item with its text, to its owner only', async () => {
    const threadId = ulid();
    const agents = await insertAgentPair(pool, USER_A);
    const a = await login('a');
    const b = await login('b');
    const leaked: string[] = [];
    b.on('message', (d) => leaked.push(String(d)));
    const got = nextFrame(a);
    const { eventId } = await insertAgentMessage(pool, {
      userId: USER_A,
      threadId,
      text: SECRET,
      ...agents,
    });
    const raw = await got;
    const frame = AgentMessageStreamFrame.parse(raw);
    expect(frame.event).toMatchObject({
      type: 'agent_message',
      id: eventId,
      thread_id: threadId,
      text: SECRET,
    });
    await new Promise((resolve) => setTimeout(resolve, NO_EVENT_WAIT_MS));
    expect(leaked).toEqual([]);
    a.close();
    b.close();
  });

  it('sends nothing for an agent.message event without a visible message', async () => {
    const agents = await insertAgentPair(pool, USER_B);
    const b = await login('b');
    const frames: string[] = [];
    b.on('message', (d) => frames.push(String(d)));
    await insertAgentMessage(pool, {
      userId: USER_B,
      threadId: ulid(),
      text: SECRET,
      eventOnly: true,
      ...agents,
    });
    await new Promise((resolve) => setTimeout(resolve, NO_EVENT_WAIT_MS));
    expect(frames).toEqual([]);
    b.close();
  });
});
