import { afterEach, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { ActionKind, ActionOutcomeSchema, Outcome, PolicyGuard } from '@magnet/guard-proto';
import type { ActionRequest } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { createGuardClient } from './client.js';
import type { ProposeInput } from './client.js';
import { canonicalize } from './jcs.js';

let server: GrpcServer | undefined;
let seen: ActionRequest | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  seen = undefined;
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
    expect(seen?.arguments).toEqual(canonicalize(input.arguments));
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
