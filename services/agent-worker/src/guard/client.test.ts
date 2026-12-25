import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { ActionKind, ActionOutcomeSchema, Outcome, PolicyGuard } from '@magnet/guard-proto';
import type { ActionRequest, CloseSecretWindowsRequest } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentGuardClients, createGuardClient } from './client.js';
import type { GuardClient } from './client.js';
import type { ProposeInput } from './client.js';
import { canonicalize } from '@magnet/runtime-contracts';

let server: GrpcServer | undefined;
let seen: ActionRequest | undefined;
let seenClose: CloseSecretWindowsRequest | undefined;
const tmpDirs: string[] = [];

beforeEach(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  await server?.close();
  server = undefined;
  seen = undefined;
  seenClose = undefined;
});

async function clientFor(fail = false) {
  server = await startGrpcServer({
    service: 'guard-test',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('guard-test', 'silent'),
    routes: (r) =>
      r.service(PolicyGuard, {
        proposeAction: (req) => {
          seen = req;
          if (fail) throw new ConnectError('boom', Code.Unavailable);
          return create(ActionOutcomeSchema, { outcome: Outcome.ALLOW, stage: 'rules' });
        },
        closeSecretWindows: (req) => {
          seenClose = req;
          if (fail) throw new ConnectError('boom', Code.Unavailable);
          return { closed: 2 };
        },
        getGateMode: () => {
          if (fail) throw new ConnectError('boom', Code.Unavailable);
          return { gateMode: 'shadow' };
        },
      }),
  });
  const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${server.port}` });
  return createGuardClient({ url: 'unused', transport });
}

const input: ProposeInput = {
  requestId: '01HZ0000000000000000000000',
  taskId: 'task',
  agentId: 'agent',
  definitionVersion: '3',
  toolRef: 'echo@1:run',
  arguments: { b: 1, a: [true] },
  destination: 'example.test',
  credentialHandle: 'cred',
  taint: ['web'],
  justification: 'because',
};

const unusedGuard: GuardClient = {
  proposeAction: () => Promise.reject(new Error('unused')),
  closeSecretWindows: () => Promise.reject(new Error('unused')),
  getGateMode: () => Promise.reject(new Error('unused')),
};

describe('createAgentGuardClients', () => {
  const A = '01HZ0000000000000000000000';
  const B = '01HZ0000000000000000000001';
  const C = '01HZ0000000000000000000002';
  function setup(max?: number) {
    const dir = mkdtempSync(join(tmpdir(), 'svid-test-'));
    tmpDirs.push(dir);
    for (const id of [A, B, C]) {
      writeFileSync(join(dir, `${id}.crt`), `crt-${id}`);
      writeFileSync(join(dir, `${id}.key`), `key-${id}`);
    }
    const made: string[] = [];
    const create = (o: { tls?: { cert: string | Buffer } }): GuardClient => {
      made.push(String(o.tls?.cert));
      return unusedGuard;
    };
    const f = createAgentGuardClients({ url: 'https://g', ca: 'ca', dir, maxCached: max, create });
    return { f, made, dir };
  }

  it('loads per-agent cert and caches the client', () => {
    const { f, made } = setup();
    expect(f(A)).toBe(f(A));
    expect(made).toEqual([`crt-${A}`]);
  });

  it('evicts least recently used beyond the bound', () => {
    const { f, made } = setup(2);
    f(A);
    f(B);
    f(A);
    f(C);
    f(B);
    expect(made).toEqual([`crt-${A}`, `crt-${B}`, `crt-${C}`, `crt-${B}`]);
  });

  it('throws non-retryably when files are missing', () => {
    const { f } = setup();
    expect(() => f('01HZ0000000000000000000009')).toThrow(/missing/);
  });

  it('rejects non-ULID ids (path traversal)', () => {
    const { f } = setup();
    expect(() => f('../etc/passwd')).toThrow(/invalid agent id/);
  });
});

describe('createGuardClient', () => {
  it('sends mapped fields, TOOL_CALL kind and JCS argument bytes', async () => {
    const client = await clientFor();
    const out = await client.proposeAction(input);
    expect(out.outcome).toBe(Outcome.ALLOW);
    expect(seen?.requestId).toBe(input.requestId);
    expect(seen?.kind).toBe(ActionKind.TOOL_CALL);
    expect(seen?.toolRef).toBe('echo@1:run');
    expect(seen?.agentId).toBe('agent');
    expect(seen?.definitionVersion).toBe('3');
    expect(seen?.destination).toBe('example.test');
    expect(seen?.credentialHandle).toBe('cred');
    expect(seen?.taint).toEqual(['web']);
    expect(seen?.justification).toBe('because');
    expect(seen?.originJson).toBeUndefined();
    expect(seen?.arguments).toEqual(canonicalize(input.arguments));
  });

  it('reads the gate mode, and a Guard error rejects', async () => {
    expect(await (await clientFor()).getGateMode()).toBe('shadow');
    await server?.close();
    await expect((await clientFor(true)).getGateMode()).rejects.toThrow(/boom/);
  });

  it('closes the windows of one exec by task and exec id, and answers how many closed', async () => {
    const client = await clientFor();
    expect(await client.closeSecretWindows({ taskId: 'task', execId: 'exec1' })).toBe(2);
    expect(seenClose?.taskId).toBe('task');
    expect(seenClose?.execId).toBe('exec1');
    await server?.close();
    await expect(
      (await clientFor(true)).closeSecretWindows({ taskId: 'task', execId: 'exec1' }),
    ).rejects.toThrow(/boom/);
  });

  it('sends the origin as optional JSON text, absent when none', async () => {
    const client = await clientFor();
    await client.proposeAction({ ...input, originJson: '[]' });
    expect(seen?.originJson).toBe('[]');
  });

  it('sends unattended only when set', async () => {
    const client = await clientFor();
    await client.proposeAction(input);
    expect(seen?.unattended).toBe(false);
    await client.proposeAction({ ...input, unattended: true });
    expect(seen?.unattended).toBe(true);
  });

  it('throws when no request id is available', async () => {
    const client = await clientFor();
    await expect(client.proposeAction({ ...input, requestId: undefined })).rejects.toThrow(
      /requestId/,
    );
  });

  it('propagates Guard errors without fallback', async () => {
    const client = await clientFor(true);
    await expect(client.proposeAction(input)).rejects.toThrow(/boom/);
  });

  it('requires TLS material without an injected transport', () => {
    expect(() => createGuardClient({ url: 'https://guard.test' })).toThrow(/TLS/);
  });

  it('refuses a non-https URL with mTLS material (would be plaintext h2c)', () => {
    const tls = { cert: 'c', key: 'k', ca: 'a' };
    expect(() => createGuardClient({ url: 'http://guard.test', tls })).toThrow(/https/);
  });
});
