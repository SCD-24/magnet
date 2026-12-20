import {
  COMPUTER_CONTROL_CHANGED_EVENT,
  EVENT_TYPES,
  INTERNAL_EVENT_TYPES,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { A, EVENT_SQL, NO_TENANT, asTenant, dbUrl, inTx, randomUlid } from './__fixtures__/db.js';

const AGENT_DELETED_EVENT = 'agent.deleted';
const RUNTIME_READABLE: readonly string[] = [
  EVENT_TYPES.messageReceived,
  EVENT_TYPES.agentMessage,
  EVENT_TYPES.agentReply,
  EVENT_TYPES.taskFailed,
  EVENT_TYPES.taskCancelled,
  EVENT_TYPES.approvalDecided,
  EVENT_TYPES.roomPauseResumed,
  COMPUTER_CONTROL_CHANGED_EVENT,
  AGENT_DELETED_EVENT,
  EVENT_TYPES.taskCancelRequested,
  EVENT_TYPES.questionAnswered,
  EVENT_TYPES.workItemTransitioned,
  EVENT_TYPES.threadCompactRequested,
  EVENT_TYPES.accountErasureRequested,
];
const EXTERNAL_TYPES: readonly string[] = ['ext.ping', 'webhook.received', 'github.push'];
const POLICY_TYPES: readonly string[] = ['policy.decision', 'policy.destination_refused'];
const INTERNAL: readonly string[] = [...INTERNAL_EVENT_TYPES];

const RUNTIME_DENIED = [
  ...INTERNAL.filter((t) => !RUNTIME_READABLE.includes(t)),
  ...EXTERNAL_TYPES,
  ...POLICY_TYPES,
];
const SCHEDULER_READABLE = [EVENT_TYPES.triggerFired, ...EXTERNAL_TYPES];
const SCHEDULER_DENIED = [
  ...INTERNAL.filter((t) => t !== EVENT_TYPES.triggerFired),
  ...POLICY_TYPES,
];

const READ_TYPES = 'SELECT type FROM event_log.event WHERE id = ANY($1)';

const sorted = (types: readonly string[]): string[] =>
  [...types].sort((x, y) => x.localeCompare(y));

async function bareReadableTypes(role: string, types: readonly string[]): Promise<string[]> {
  const ids = types.map(() => randomUlid());
  let visible: string[] = [];
  await inTx(async (c) => {
    await asTenant(c, A);
    for (const [i, type] of types.entries()) {
      await c.query(EVENT_SQL, [ids[i], A, type, null]);
    }
    await asTenant(c, NO_TENANT);
    await c.query(`SET LOCAL ROLE ${role}`);
    const res = await c.query<{ type: string }>(READ_TYPES, [ids]);
    visible = res.rows.map((r) => r.type);
  });
  return sorted(visible);
}

describe.skipIf(!dbUrl)('narrowed cross-tenant event reads (0110, integration)', () => {
  it('lets runtime_service read only its nine subscriber types across tenants', async () => {
    const visible = await bareReadableTypes('runtime_service', [
      ...RUNTIME_READABLE,
      ...RUNTIME_DENIED,
    ]);
    expect(visible).toEqual(sorted(RUNTIME_READABLE));
  });

  it('lets scheduler_service read trigger.fired and external types, not internal or policy.*', async () => {
    const visible = await bareReadableTypes('scheduler_service', [
      ...SCHEDULER_READABLE,
      ...SCHEDULER_DENIED,
    ]);
    expect(visible).toEqual(sorted(SCHEDULER_READABLE));
  });
});
