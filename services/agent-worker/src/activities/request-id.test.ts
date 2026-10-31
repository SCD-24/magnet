import { describe, expect, it } from 'vitest';
import { computerRequestId, connectorRequestId } from './request-id.js';
import type { RequestIdParts } from './request-id.js';

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const parts: RequestIdParts = {
  taskId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  round: 1,
  ordinal: 0,
  toolRef: 'computer@1:click',
  arguments: { x: 1, y: 2 },
  destination: 'desktop',
  credentialHandle: 'cred',
};

describe('computerRequestId', () => {
  it('is a ULID-shaped string, stable across calls and key order', () => {
    const id = computerRequestId(parts);
    expect(id).toMatch(ULID);
    expect(computerRequestId({ ...parts })).toBe(id);
    expect(computerRequestId({ ...parts, arguments: { y: 2, x: 1 } })).toBe(id);
  });

  it.each([
    ['task', { taskId: '01ARZ3NDEKTSV4RRFFQ69G5FAW' }],
    ['round', { round: 2 }],
    ['ordinal', { ordinal: 1 }],
    ['salt', { salt: 'control' }],
    ['tool', { toolRef: 'computer@1:type' }],
    ['arguments', { arguments: { x: 1, y: 3 } }],
    ['destination', { destination: 'other' }],
    ['credential', { credentialHandle: 'other' }],
  ] as [string, Partial<RequestIdParts>][])('differs when the %s differs', (_n, change) => {
    expect(computerRequestId({ ...parts, ...change })).not.toBe(computerRequestId(parts));
  });
});

describe('computerRequestId golden values', () => {
  it('keeps the ids in-flight retries and approval resumes already hold', () => {
    expect(computerRequestId(parts)).toBe('703T17APPEKYZR8G2TTFTEKY7C');
    expect(computerRequestId({ ...parts, round: 3, ordinal: 2, salt: 'control' })).toBe(
      '500YK2TZGYHY7Y21QXXQMM7CYF',
    );
  });
});

describe('connectorRequestId', () => {
  const connector: RequestIdParts = { ...parts, toolRef: 'echo@1:run', destination: 'dest' };

  it('is a ULID-shaped string, stable across calls and key order', () => {
    const id = connectorRequestId(connector);
    expect(id).toMatch(ULID);
    expect(connectorRequestId({ ...connector, arguments: { y: 2, x: 1 } })).toBe(id);
  });

  it('is separated from the computer id of the same parts', () => {
    expect(connectorRequestId(parts)).not.toBe(computerRequestId(parts));
  });

  it.each([
    ['task', { taskId: '01ARZ3NDEKTSV4RRFFQ69G5FAW' }],
    ['round', { round: 2 }],
    ['ordinal', { ordinal: 1 }],
    ['salt', { salt: 'control' }],
    ['tool', { toolRef: 'echo@1:other' }],
    ['arguments', { arguments: { x: 1, y: 3 } }],
    ['destination', { destination: 'other' }],
    ['credential', { credentialHandle: 'other' }],
  ] as [string, Partial<RequestIdParts>][])('differs when the %s differs', (_n, change) => {
    expect(connectorRequestId({ ...connector, ...change })).not.toBe(connectorRequestId(connector));
  });
});
