import { Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { codeOf, logger, ulid } from './test-support.js';
import {
  createGetToolRisk,
  createGetToolRisks,
  parseToolRef,
  registerToolRisk,
} from './tool-risk.js';

describe('parseToolRef (no DB)', () => {
  it.each(['', 'a', 'a@1', 'a@1:', 'a@x:read', 'a@0:read', ':read', 'a@1:r:w', 'a b@1:read'])(
    'rejects %j',
    (ref) => {
      expect(() => parseToolRef(ref)).toThrow(ConnectError);
    },
  );

  it('parses tool ids with / . - and int4 versions only', () => {
    expect(parseToolRef('mcp/github@1000000000:read')).toEqual({
      toolId: 'mcp/github',
      version: '1000000000',
      action: 'read',
    });
    expect(() => parseToolRef('x@2147483648:read')).toThrow(ConnectError);
    expect(parseToolRef('x@2147483647:read').version).toBe('2147483647');
  });

  it('maps malformed refs and bad user ids to InvalidArgument without touching the DB', async () => {
    const handler = createGetToolRisk(undefined as unknown as pg.Pool, logger);
    expect(await codeOf(handler({ userId: ulid(), toolRef: 'bad' }))).toBe(Code.InvalidArgument);
    expect(await codeOf(handler({ userId: 'nope', toolRef: 'a@1:read' }))).toBe(
      Code.InvalidArgument,
    );
  });
});

describe('createGetToolRisks (no DB)', () => {
  it('rejects >64 refs and bad user ids; answers all-invalid batches without a query', async () => {
    const batch = createGetToolRisks(undefined as unknown as pg.Pool, logger);
    const many = Array.from({ length: 65 }, () => 'a@1:read');
    expect(await codeOf(batch({ userId: ulid(), toolRefs: many }))).toBe(Code.InvalidArgument);
    expect(await codeOf(batch({ userId: 'x', toolRefs: [] }))).toBe(Code.InvalidArgument);
    expect(await codeOf(batch({ userId: ulid(), toolRefs: [] }))).toBe(Code.InvalidArgument);
    const res = await batch({ userId: ulid(), toolRefs: ['bad'] });
    expect(res.results?.[0]?.result?.case).toBe('error');
  });
});

describe('registerToolRisk (no DB)', () => {
  it('answers an empty ListCodeHosts without a catalogue', () => {
    let impl: { listCodeHosts: () => unknown } | undefined;
    const router = {
      service: (_s: unknown, i: { listCodeHosts: () => unknown }) => {
        impl = i;
      },
    };
    registerToolRisk(
      router as unknown as Parameters<typeof registerToolRisk>[0],
      undefined as unknown as pg.Pool,
      logger,
    );
    expect(impl?.listCodeHosts()).toEqual({ hosts: [] });
  });
});
