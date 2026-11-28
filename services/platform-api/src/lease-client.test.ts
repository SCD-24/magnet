import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LEASE_REQUEST_TIMEOUT_MS,
  LEASE_RESPONSE_MAX_BYTES,
  leaseEndpointOf,
  postJsonForBody,
  requestLease,
} from './lease-client.js';
import type { PostForBody } from './lease-client.js';
import {
  INSTANCE_ID,
  KEY,
  KEY_ID,
  KID,
  OTHER_INSTANCE_ID,
  PUBLIC_KEYS,
  activePayload,
  revokedPayload,
  signByAttacker,
  signToken,
} from './lease-harness.js';

afterEach(() => vi.useRealTimers());

describe('leaseEndpointOf', () => {
  it.each([
    ['https://license.example.test', 'production', 'https://license.example.test/v1/leases'],
    [
      'https://license.example.test/base/',
      'production',
      'https://license.example.test/base/v1/leases',
    ],
    [' http://localhost:4300 ', 'development', 'http://localhost:4300/v1/leases'],
  ])('%s in %s -> %s', (raw, env, href) => {
    expect(leaseEndpointOf(raw, env)?.href).toBe(href);
  });

  it.each([
    [undefined, 'production'],
    ['', 'production'],
    ['http://license.example.test', 'production'],
    ['ftp://license.example.test', 'development'],
    ['https://user:pw@license.example.test', 'production'],
    ['not a url', 'development'],
  ])('refuses %j in %s', (raw, env) => {
    expect(leaseEndpointOf(raw, env)).toBeUndefined();
  });
});

/** requestLease against a canned reply. */
function ask(reply: Awaited<ReturnType<PostForBody>> | Error, instanceId = INSTANCE_ID) {
  const post = vi.fn<PostForBody>(() =>
    reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply),
  );
  const endpoint = new URL('https://license.example.test/v1/leases');
  const pending = requestLease({
    ...{ endpoint, key: KEY, keyId: KEY_ID, instanceId, post },
    verify: { publicKeys: PUBLIC_KEYS },
  });
  return { pending, post };
}

const ok = (token: string) => ({ status: 200, body: JSON.stringify({ response: token }) });

describe('requestLease', () => {
  it('posts {key, instance_id} and answers the verified active decision with its token and kid', async () => {
    const token = signToken(activePayload());
    const { pending, post } = ask(ok(token));
    const answer = await pending;
    expect(answer).toMatchObject({ ok: true, token, kid: KID, decision: { status: 'active' } });
    expect(JSON.parse(post.mock.calls[0]?.[1] as string)).toEqual({
      key: KEY,
      instance_id: INSTANCE_ID,
    });
  });

  it.each(['revoked', 'unknown_key', 'bound_elsewhere'])(
    'answers a signed revoked/%s',
    async (reason) => {
      const { pending } = ask(ok(signToken(revokedPayload(reason))));
      expect(await pending).toMatchObject({ ok: true, decision: { status: 'revoked', reason } });
    },
  );

  it.each([
    ['a 4xx', { status: 400, body: '{}' }, 'http_status'],
    ['a 5xx', { status: 503, body: '' }, 'http_status'],
    ['a redirect', { status: 302, body: '' }, 'http_status'],
    ['a body that is not JSON', { status: 200, body: '<html>' }, 'bad_response'],
    ['a body without response', { status: 200, body: '{"lease":1}' }, 'bad_response'],
    ['an untrusted signature', ok(signByAttacker(activePayload())), 'signature'],
    ['an unknown kid', ok(signToken(activePayload(), { kid: 'other' })), 'unknown_kid'],
    ['a forbidden header', ok(signToken(activePayload(), { jku: 'https://x' })), 'header'],
  ])('fails on %s', async (_label, reply, error) => {
    expect(await ask(reply).pending).toMatchObject({ ok: false, error });
  });

  it('ignores an answer for another instance', async () => {
    const token = signToken(activePayload({ instance_id: OTHER_INSTANCE_ID }));
    expect(await ask(ok(token)).pending).toEqual({ ok: false, error: 'mismatch' });
  });

  it.each([
    ['ETIMEDOUT', 'timeout'],
    ['ECONNREFUSED', 'network'],
    ['ETOOBIG', 'bad_response'],
  ])('maps a transport %s to %s', async (code, error) => {
    const err = Object.assign(new Error(code), { code });
    expect(await ask(err).pending).toEqual({ ok: false, error });
  });
});

/** A fake transport: records the call; the test drives the response or the error. */
function fakeTransport() {
  const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  const transport = vi.fn(() => req) as unknown as typeof http.request;
  return { req, transport };
}

/** A response that emits `chunks` then ends. */
function respond(req: EventEmitter, status: number, chunks: string[]): void {
  const res = new EventEmitter() as EventEmitter & { statusCode: number };
  res.statusCode = status;
  req.emit('response', res);
  for (const c of chunks) res.emit('data', Buffer.from(c));
  res.emit('end');
}

describe('postJsonForBody', () => {
  it('posts JSON over https for an https URL and resolves with the status and body', async () => {
    const https = fakeTransport();
    const plain = fakeTransport();
    const post = postJsonForBody({ https: https.transport, http: plain.transport });
    const pending = post(new URL('https://license.example.test/v1/leases'), '{"a":1}');
    respond(https.req, 200, ['{"resp', 'onse":"x"}']);
    await expect(pending).resolves.toEqual({ status: 200, body: '{"response":"x"}' });
    expect(plain.transport).not.toHaveBeenCalled();
    expect(https.req.end).toHaveBeenCalledWith('{"a":1}');
  });

  it('never follows a redirect: the 3xx is returned', async () => {
    const t = fakeTransport();
    const pending = postJsonForBody({ https: t.transport, http: t.transport })(
      new URL('http://localhost/v1/leases'),
      '{}',
    );
    respond(t.req, 307, []);
    await expect(pending).resolves.toEqual({ status: 307, body: '' });
    expect(t.transport).toHaveBeenCalledTimes(1);
  });

  it('rejects ETOOBIG and destroys the request for a body over the limit', async () => {
    const t = fakeTransport();
    const pending = postJsonForBody({ https: t.transport, http: t.transport })(
      new URL('https://license.example.test/v1/leases'),
      '{}',
    );
    const settled = expect(pending).rejects.toMatchObject({ code: 'ETOOBIG' });
    respond(t.req, 200, ['x'.repeat(LEASE_RESPONSE_MAX_BYTES + 1)]);
    await settled;
    expect(t.req.destroy).toHaveBeenCalled();
  });

  it('rejects ETIMEDOUT after 10 s and destroys the request', async () => {
    vi.useFakeTimers();
    const t = fakeTransport();
    const pending = postJsonForBody({ https: t.transport, http: t.transport })(
      new URL('https://license.example.test/v1/leases'),
      '{}',
    );
    const settled = expect(pending).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(LEASE_REQUEST_TIMEOUT_MS);
    await settled;
    expect(t.req.destroy).toHaveBeenCalledTimes(1);
  });
});
