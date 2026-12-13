import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config.js';
import type { GuardClient, GuardClientOptions } from '../guard/client.js';
import type { AgentSvid, SvidSource } from '../guard/spire-svids.js';
import { parseProposeArgs, proposeClient } from './propose.js';

const BASE = [
  '--task',
  't1',
  '--agent',
  'a1',
  '--definition-version',
  'v1',
  '--tool-ref',
  'http.get',
  '--destination',
  'example.com',
  '--credential',
  'h1',
  '--args',
  '{"x":1}',
];

describe('parseProposeArgs', () => {
  it('parses all flags and uses the generated request id', () => {
    expect(parseProposeArgs(BASE, () => 'GEN')).toEqual({
      requestId: 'GEN',
      taskId: 't1',
      agentId: 'a1',
      definitionVersion: 'v1',
      toolRef: 'http.get',
      arguments: { x: 1 },
      destination: 'example.com',
      credentialHandle: 'h1',
    });
  });

  it('prefers an explicit --request-id', () => {
    const input = parseProposeArgs([...BASE, '--request-id', 'REQ'], () => 'GEN');
    expect(input.requestId).toBe('REQ');
  });

  it('names a missing required flag', () => {
    const argv = BASE.slice(2);
    expect(() => parseProposeArgs(argv, () => 'GEN')).toThrow('--task');
  });

  it('accepts an empty --credential: first-party tools (computer@) carry none', () => {
    const argv = BASE.map((v) => (v === 'h1' ? '' : v));
    expect(parseProposeArgs(argv, () => 'GEN').credentialHandle).toBe('');
  });

  it('rejects invalid JSON args', () => {
    const argv = [...BASE.slice(0, -1), '{nope'];
    expect(() => parseProposeArgs(argv, () => 'GEN')).toThrow('--args');
  });
});

describe('proposeClient', () => {
  const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const SVID: AgentSvid = {
    cert: 'CERT',
    key: 'KEY',
    spiffeId: `spiffe://magnet.local/agent/${AGENT}`,
    expiresAt: 0n,
  };
  const spireConfig = {
    LOG_LEVEL: 'silent',
    GUARD_URL: 'https://policy-guard:4201',
    GUARD_TLS_CA: '/tls/bundle.pem',
    SPIRE_AGENT_ADMIN_SOCKET: '/run/spire/agent/admin/admin.sock',
  } as Config;

  function seams() {
    const svids: SvidSource = { svidFor: vi.fn(() => Promise.resolve(SVID)), close: vi.fn() };
    const guard: GuardClient = {
      proposeAction: vi.fn(),
      closeSecretWindows: vi.fn(),
      getGateMode: vi.fn(),
    };
    const create = vi.fn<(o: GuardClientOptions) => GuardClient>(() => guard);
    const svidSource = vi.fn(() => svids);
    return { svids, create, svidSource, readFile: () => Buffer.from('CA') };
  }

  it("presents the agent's SPIRE SVID when SPIRE_AGENT_ADMIN_SOCKET is set", async () => {
    const t = seams();
    const client = proposeClient(spireConfig, t);
    await client.guardFor(AGENT).proposeAction(parseProposeArgs(BASE, () => 'GEN'));
    expect(t.svidSource).toHaveBeenCalledWith(spireConfig.SPIRE_AGENT_ADMIN_SOCKET);
    expect(t.svids.svidFor).toHaveBeenCalledWith(AGENT);
    expect(t.create).toHaveBeenCalledWith({
      url: spireConfig.GUARD_URL,
      tls: { cert: 'CERT', key: 'KEY', ca: Buffer.from('CA') },
    });
    client.close();
    expect(t.svids.close).toHaveBeenCalled();
  });

  it('keeps the file-based mode, which needs the static client cert', () => {
    const fileConfig = { ...spireConfig, SPIRE_AGENT_ADMIN_SOCKET: undefined };
    expect(() => proposeClient(fileConfig, seams())).toThrow('GUARD_TLS_CERT');
  });
});
