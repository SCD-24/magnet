/**
 * The first proof that the egress proxy and the Policy Guard work together: both real binaries, their
 * real gRPC client path, real mutual TLS with test-generated certificates and a real database. With
 * DATABASE_URL set every dependency is required: a missing binary or tool fails this file, it never
 * skips. Without DATABASE_URL the suites skip like every other `*.db.test.ts`, and the integration
 * runner (REQUIRE_INTEGRATION_SERVICES=1, see vitest.shared.ts) fails before this file loads.
 *
 * Reason codes are read from the proxy's 403 JSON body (`{"reason": ...}`, `refuse` in vm_serve.rs).
 * Modes are set only on these child processes.
 */
import { createServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalScope } from '@magnet/guard-proto';
import {
  approveForRun,
  cardsOf,
  decideCard,
  startGuard,
  startProxy,
  startWorld,
  stopWorld,
} from './egress-gate-e2e-harness.js';
import type { CardRow, GuardHandle, ProxyHandle, World } from './egress-gate-e2e-harness.js';
import { finishTask, seedAgent } from './egress-gate-e2e-seed-harness.js';
import type { SeededAgent } from './egress-gate-e2e-seed-harness.js';
import type { LogLine } from './egress-gate-e2e-processes.js';
import { waitUntil } from './egress-gate-e2e-processes.js';
import { connectThroughProxy } from './egress-gate-e2e-vm-client.js';
import type { Tunnel, VmAnswer } from './egress-gate-e2e-vm-client.js';

/** RECHECK_EVERY in services/egress-proxy/src/vm/gate.rs; it has no runtime knob. */
const RECHECK_MS = 30_000;
/** A recheck's own bound: up to 2 s queueing plus a 2 s check, plus scheduling. */
const RECHECK_BOUND_MS = 5_000;
/** How long a control tunnel is watched after the other tunnel's cut, to see that it is not cut. */
const CONTROL_WATCH_MS = 1_500;
const LOG_MS = 5_000;
const WORLD_TIMEOUT_MS = 600_000;
const RECHECK_TEST_TIMEOUT_MS = 60_000;
const CASE_TIMEOUT_MS = 30_000;
const STATUS_OK = 200;
const STATUS_FORBIDDEN = 403;

const hasDb = Boolean(process.env['DATABASE_URL']);

let world: World | undefined;

function theWorld(): World {
  if (world === undefined) throw new Error('the egress gate e2e world did not start');
  return world;
}

beforeAll(async () => {
  if (!hasDb) return;
  world = await startWorld();
}, WORLD_TIMEOUT_MS);

afterAll(async () => {
  if (!hasDb) return;
  await stopWorld(world);
}, CASE_TIMEOUT_MS);

function attempt(
  proxy: ProxyHandle,
  seeded: SeededAgent,
  peer = 'computer-runtime',
  host?: string,
) {
  const w = theWorld();
  return connectThroughProxy({
    port: proxy.vmPort,
    peer: w.pki.leaf(peer),
    userId: seeded.userId,
    agentId: seeded.agentId,
    vmId: seeded.vmId,
    host: host ?? w.upstream.host,
  });
}

function refusal(reason: string): Partial<VmAnswer> {
  return { status: STATUS_FORBIDDEN, reason };
}

function openTunnel(answer: VmAnswer): Tunnel {
  expect(answer.status).toBe(STATUS_OK);
  if (answer.tunnel === undefined) throw new Error('a 200 without a tunnel');
  return answer.tunnel;
}

function logged(proxy: ProxyHandle, matches: (line: LogLine) => boolean, what: string) {
  return waitUntil(() => proxy.process.logs().find(matches), LOG_MS, what);
}

/** A new agent whose run holds an approved grant for the upstream, and the attempt that passes. */
async function approvedAgent(guard: GuardHandle, proxy: ProxyHandle) {
  const w = theWorld();
  const seeded = await seedAgent(w);
  expect(await attempt(proxy, seeded)).toMatchObject(refusal('approval_required'));
  const [card] = await cardsOf(w, seeded);
  if (card === undefined) throw new Error('no card was raised');
  await approveForRun(w, guard, seeded, card);
  return { seeded, card, answer: await attempt(proxy, seeded) };
}

async function expectCutForEndedGrant(proxy: ProxyHandle, agentId: string): Promise<void> {
  const cut = await logged(
    proxy,
    (l) => l.fields?.['message'] === 'egress.gate_cut' && l.fields['agent_id'] === agentId,
    'the cut of the ended grant',
  );
  expect(cut.fields?.['cause']).toBe('grant_ended');
}

async function expectStillOpen(tunnel: Tunnel): Promise<void> {
  const stayed = await Promise.race([
    tunnel.closed.then(() => false),
    new Promise<boolean>((done) => setTimeout(() => done(true), CONTROL_WATCH_MS)),
  ]);
  expect(stayed).toBe(true);
  await tunnel.echo('a-live-grant-survives-its-recheck');
  tunnel.close();
}

describe.skipIf(!hasDb)('egress gate in enforce: real proxy, real Guard, real mTLS', () => {
  let guard: GuardHandle;
  let proxy: ProxyHandle;

  beforeAll(async () => {
    guard = await startGuard(theWorld(), 'enforce');
    proxy = await startProxy(theWorld(), { mode: 'enforce', guardUrl: guard.url });
  }, CASE_TIMEOUT_MS);

  it(
    'denies an arbitrary https host the gate has not allowed, with no tunnel',
    async () => {
      const seeded = await seedAgent(theWorld());
      const answer = await attempt(proxy, seeded, 'computer-runtime', 'attacker.example');
      expect(answer).toMatchObject(refusal('approval_required'));
      expect(answer.tunnel).toBeUndefined();
      const [card] = await cardsOf(theWorld(), seeded);
      expect(card).toMatchObject({ destination: 'egress:attacker.example', status: 'pending' });
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'refuses a new host with approval_required and keeps one card across attempts',
    async () => {
      const w = theWorld();
      const seeded = await seedAgent(w);
      expect(await attempt(proxy, seeded)).toMatchObject(refusal('approval_required'));
      expect(await attempt(proxy, seeded)).toMatchObject(refusal('approval_required'));
      const burst = await Promise.all([1, 2, 3].map(() => attempt(proxy, seeded)));
      for (const answer of burst) expect(answer).toMatchObject(refusal('approval_required'));
      const cards = await cardsOf(w, seeded);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        status: 'pending',
        destination_gate: true,
        origin: null,
        destination: `egress:${w.upstream.host}`,
      });
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'lets a retry through once the card is approved for the run',
    async () => {
      const { seeded, card, answer } = await approvedAgent(guard, proxy);
      const tunnel = openTunnel(answer);
      await tunnel.echo(`through-${seeded.agentId}`);
      tunnel.close();
      const [decided] = await cardsOf(theWorld(), seeded);
      expect(decided).toMatchObject({ id: card.id, status: 'approved' });
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'lets a retry through after approve once, and a denied host stays refused with no new card',
    async () => {
      const w = theWorld();
      const scope = ApprovalScope.ONCE;
      const approved = await seedAgent(w);
      await attempt(proxy, approved);
      const [once] = await cardsOf(w, approved);
      await decideCard(w, guard, approved, once as CardRow, { approve: true, scope });
      const tunnel = openTunnel(await attempt(proxy, approved));
      tunnel.close();
      const denied = await seedAgent(w);
      await attempt(proxy, denied);
      const [card] = await cardsOf(w, denied);
      await decideCard(w, guard, denied, card as CardRow, { approve: false, scope });
      expect(await attempt(proxy, denied)).toMatchObject(refusal('approval_denied'));
      expect(await cardsOf(w, denied)).toHaveLength(1);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'cuts a live tunnel within the recheck bound when the grant ends, and only that one',
    async () => {
      const control = await approvedAgent(guard, proxy);
      const controlTunnel = openTunnel(control.answer);
      const subject = await approvedAgent(guard, proxy);
      const tunnel = openTunnel(subject.answer);
      const opened = Date.now();
      await tunnel.echo('before-the-grant-ends');
      await finishTask(theWorld(), subject.seeded);
      await tunnel.closed;
      expect(Date.now() - opened).toBeLessThanOrEqual(RECHECK_MS + RECHECK_BOUND_MS);
      await expectCutForEndedGrant(proxy, subject.seeded.agentId);
      await expectStillOpen(controlTunnel);
    },
    RECHECK_TEST_TIMEOUT_MS,
  );

  it(
    'refuses with no_active_run and raises no card without an unfinished task in a run',
    async () => {
      const w = theWorld();
      const finished = await seedAgent(w, { status: 'done', inRun: true });
      const runless = await seedAgent(w, { status: 'running', inRun: false });
      for (const seeded of [finished, runless]) {
        expect(await attempt(proxy, seeded)).toMatchObject(refusal('no_active_run'));
        expect(await cardsOf(w, seeded)).toHaveLength(0);
      }
    },
    CASE_TIMEOUT_MS,
  );
});

describe.skipIf(!hasDb)('egress gate in enforce: a Guard outage', () => {
  it(
    'refuses with gate_unavailable once the Guard is down',
    async () => {
      const w = theWorld();
      const guard = await startGuard(w, 'enforce');
      const proxy = await startProxy(w, { mode: 'enforce', guardUrl: guard.url });
      const seeded = await seedAgent(w);
      expect(await attempt(proxy, seeded)).toMatchObject(refusal('approval_required'));
      await guard.process.kill();
      expect(await attempt(proxy, seeded)).toMatchObject(refusal('gate_unavailable'));
      expect(await cardsOf(w, seeded)).toHaveLength(1);
      await proxy.process.kill();
    },
    CASE_TIMEOUT_MS,
  );
});

describe.skipIf(!hasDb)('egress gate peer identity over real mTLS', () => {
  it(
    'the Guard refuses a proxy with another workload identity',
    async () => {
      const w = theWorld();
      const guard = await startGuard(w, 'enforce');
      const opts = { mode: 'enforce', guardUrl: guard.url, workload: 'platform-api' } as const;
      const proxy = await startProxy(w, opts);
      expect(await attempt(proxy, await seedAgent(w))).toMatchObject(refusal('gate_unavailable'));
      await logged(
        proxy,
        (l) => l.fields?.['gate'] === 'enforce' && l.fields['reason'] === 'permission_denied',
        'the Guard refusing the peer',
      );
      await Promise.all([proxy.process.kill(), guard.process.kill()]);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'the VM listener closes a peer that is not computer-runtime',
    async () => {
      const w = theWorld();
      const proxy = await startProxy(w, { mode: 'off', guardUrl: 'https://127.0.0.1:1' });
      const refused = attempt(proxy, await seedAgent(w), 'platform-api');
      await expect(refused).rejects.toThrow('connection closed');
      await proxy.process.kill();
    },
    CASE_TIMEOUT_MS,
  );
});

/** A TCP listener standing where a Guard would be, counting who connects. */
async function startProbe(): Promise<{ url: string; connections: () => number; server: Server }> {
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { url: `https://127.0.0.1:${String(port)}`, connections: () => count, server };
}

describe.skipIf(!hasDb)('egress gate off', () => {
  it(
    'never refuses a new host and never calls the Guard',
    async () => {
      const w = theWorld();
      const probe = await startProbe();
      const off = await startProxy(w, { mode: 'off', guardUrl: probe.url });
      const seeded = await seedAgent(w);
      const tunnel = openTunnel(await attempt(off, seeded));
      await tunnel.echo('off-passes');
      tunnel.close();
      expect(probe.connections()).toBe(0);
      expect(await cardsOf(w, seeded)).toHaveLength(0);
      // The probe can see a call: the same proxy in enforce reaches it and fails closed.
      const enforcing = await startProxy(w, { mode: 'enforce', guardUrl: probe.url });
      expect(await attempt(enforcing, seeded)).toMatchObject(refusal('gate_unavailable'));
      expect(probe.connections()).toBeGreaterThan(0);
      await Promise.all([off.process.kill(), enforcing.process.kill()]);
      probe.server.close();
    },
    CASE_TIMEOUT_MS,
  );
});

describe.skipIf(!hasDb)('egress gate in shadow', () => {
  it(
    'never refuses a new host, logs what the Guard answers, raises no card and fails the dev rules closed when the Guard is down',
    async () => {
      const w = theWorld();
      const guard = await startGuard(w, 'shadow');
      const proxy = await startProxy(w, { mode: 'shadow', guardUrl: guard.url });
      const seeded = await seedAgent(w);
      const tunnel = openTunnel(await attempt(proxy, seeded));
      await tunnel.echo('shadow-passes');
      tunnel.close();
      const line = await logged(
        proxy,
        (l) => l.fields?.['gate'] === 'shadow' && l.fields['agent_id'] === seeded.agentId,
        'the shadow observation',
      );
      expect(line.fields).toMatchObject({ decision: 'would_ask', reason: 'approval_required' });
      // The host is not dialed for the assertion: shadow still logs the would-ask.
      const pending = attempt(proxy, seeded, 'computer-runtime', 'attacker.example');
      const denied = await logged(
        proxy,
        (l) => l.fields?.['gate'] === 'shadow' && l.fields['host'] === 'attacker.example',
        'shadow would-deny of attacker.example',
      );
      expect(denied.fields).toMatchObject({ decision: 'would_ask', reason: 'approval_required' });
      await pending.catch(() => undefined);
      expect(await cardsOf(w, seeded)).toHaveLength(0);
      await guard.process.kill();
      // Shadow never refuses for the destination gate, but the dev rules, which come with any Guard
      // client, fail closed when the Guard cannot answer.
      expect(await attempt(proxy, await seedAgent(w))).toMatchObject(
        refusal('dev_gate_unavailable'),
      );
      await proxy.process.kill();
    },
    CASE_TIMEOUT_MS,
  );
});
