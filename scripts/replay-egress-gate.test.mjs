/**
 * Tests for replay-egress-gate.mjs. Run with: node --test scripts/replay-egress-gate.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHost, parseAllowFile, replay } from './replay-egress-gate.mjs';

/**
 * Builds one egress.decision line in the default tracing JSON layout.
 * @param {string} timestamp - RFC 3339 timestamp.
 * @param {string} agentId - agent_id field; empty for service callers.
 * @param {string} host - host field, as logged.
 * @returns {string} one JSON line.
 */
function decisionLine(timestamp, agentId, host) {
  return JSON.stringify({
    timestamp,
    level: 'INFO',
    fields: { decision: 'allow', reason: 'allow', host, agent_id: agentId, caller: 'vm' },
    target: 'egress.decision',
  });
}

const TASKS = [
  'task_id,run_id,agent_id,started_at,finished_at',
  't1,r1,A,2026-11-04T10:00:00.000000Z,2026-11-04T10:05:00.000000Z',
  't2,r2,A,2026-11-04T11:00:00.000000Z,2026-11-04T11:05:00.000000Z',
  't3,r3,B,2026-11-04T12:00:00.000000Z,2026-11-04T12:05:00.000000Z',
].join('\n');

const LOG = [
  decisionLine('2026-11-04T10:01:00.000000Z', 'A', 'jobs.example.com'),
  decisionLine('2026-11-04T10:02:00.000000Z', 'A', 'evil.example.com'),
  decisionLine('2026-11-04T10:03:00.000000Z', 'A', 'EVIL.example.com.'),
  decisionLine('2026-11-04T11:01:00.000000Z', 'A', 'evil.example.com'),
  decisionLine('2026-11-04T11:02:00.000000Z', 'A', 'api.example.com'),
  decisionLine('2026-11-04T11:03:00.000000Z', 'A', 'tracker.example.net'),
  decisionLine('2026-11-04T12:01:00.000000Z', 'B', 'evil.example.com'),
  '',
  'not json at all',
  '{"timestamp":"2026-11-04T10:04:00.000000Z","target":"egress.tunnel_closed","fields":{}}',
  decisionLine('2026-11-04T10:30:00.000000Z', 'B', 'evil.example.com'),
  decisionLine('2026-11-04T10:02:00.000000Z', '', 'evil.example.com'),
].join('\n');

const ALLOW_FILE = 'jobs.example.com\n\nAPI.Example.com.\n';

const REPORT_HEAD = [
  'Egress gate replay',
  'runs seen: 3',
  'runs with an outside host: 3',
  'lines skipped (not JSON or not egress.decision): 2',
  'lines matching no run: 2',
  'per run, in start order (hosts = distinct, new = not carded before by this agent):',
];
const REPORT_LIMIT =
  'limit: the numbers describe the sample given only, not any other user, system or period.';

const REPORT_WITH_FILE = [
  ...REPORT_HEAD,
  '  run r1 agent A: hosts=2 new=2 outside=1 cards none=2 remembered=2 listed=1',
  '  run r2 agent A: hosts=3 new=2 outside=2 cards none=3 remembered=2 listed=1',
  '  run r3 agent B: hosts=1 new=1 outside=1 cards none=1 remembered=1 listed=1',
  'cards, nothing remembered: 6',
  'cards, exact hosts remembered: 5',
  'cards, listed hosts allowed: 3',
  'worst run: r2 (agent A) with 3 hosts',
  REPORT_LIMIT,
].join('\n');

const REPORT_WITHOUT_FILE = [
  ...REPORT_HEAD,
  '  run r1 agent A: hosts=2 new=2 outside=2 cards none=2 remembered=2',
  '  run r2 agent A: hosts=3 new=2 outside=3 cards none=3 remembered=2',
  '  run r3 agent B: hosts=1 new=1 outside=1 cards none=1 remembered=1',
  'cards, nothing remembered: 6',
  'cards, exact hosts remembered: 5',
  'worst run: r2 (agent A) with 3 hosts',
  REPORT_LIMIT,
].join('\n');

test('normalizeHost matches crates/service-kit/src/host.rs cases', () => {
  const cases = [
    ['api.example.com', 'api.example.com'],
    ['API.Example.COM', 'api.example.com'],
    ['api.example.com.', 'api.example.com'],
    ['API.EXAMPLE.COM.', 'api.example.com'],
    ['api.example.com..', 'api.example.com.'],
    ['*.Example.com', '*.example.com'],
    ['.', ''],
    ['', ''],
    ['BÜCHER.example', 'bÜcher.example'],
  ];
  for (const [input, want] of cases) assert.equal(normalizeHost(input), want, input);
});

test('parseAllowFile normalizes hosts and ignores blank lines', () => {
  assert.deepEqual([...parseAllowFile(ALLOW_FILE)], ['jobs.example.com', 'api.example.com']);
});

test('replay with an allow file reports the listed-hosts case', () => {
  assert.equal(replay(LOG, TASKS, ALLOW_FILE), REPORT_WITH_FILE);
});

test('replay without an allow file omits that case and treats every host as outside', () => {
  assert.equal(replay(LOG, TASKS), REPORT_WITHOUT_FILE);
});
