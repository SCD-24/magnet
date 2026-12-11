import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  AGENT_2,
  BLOCKED_HEADERS,
  HOST,
  INJECTION_REFUSALS,
  MAX_HOST_LENGTH,
  ROUTE_REFUSALS,
  SECRET_PATH,
  VALUE,
  codeOf,
  credPath,
  getValues,
  del,
  hostOfLength,
  hostPath,
  logsOf,
  mixedCase,
  other,
  platform,
  put,
  putRoutes,
  route,
  setup,
  stored,
} from './secrets.test.helpers.js';

describe('UserSecrets.PutSecret', () => {
  it.each([
    ['bearer', {}, 'Authorization', `Bearer ${VALUE}`],
    [
      'basic',
      { username: 'alice' },
      'Authorization',
      `Basic ${Buffer.from(`alice:${VALUE}`).toString('base64')}`,
    ],
    ['header', { header: 'X-Api-Key' }, 'X-Api-Key', VALUE],
  ])('writes the formatted record and host index for %s', async (scheme, extra, header, value) => {
    const { kv, impl } = setup();
    await impl.putSecret(put({ scheme, ...extra }), platform);
    expect(kv.get(credPath('github'))).toEqual({ header, value, host: HOST });
    expect(kv.get(hostPath(HOST))).toEqual({ handle: 'user.github', routes: [stored()] });
  });

  it.each([
    ['uppercase name', { name: 'Git' }],
    ['empty name', { name: '' }],
    ['long name', { name: 'a'.repeat(41) }],
    ['host with port', { host: 'a.example.com:443' }],
    ['wildcard host', { host: '*.example.com' }],
    ['uppercase host', { host: 'API.example.com' }],
    ['host one over the length limit', { host: hostOfLength(MAX_HOST_LENGTH + 1) }],
    ['ipv4 host', { host: '10.0.0.1' }],
    ['bracketed ipv6 host', { host: '[::1]' }],
    ['bad scheme', { scheme: 'digest' }],
    ['header scheme without header', { scheme: 'header' }],
    ['header with space', { scheme: 'header', header: 'X Key' }],
    ['Host header', { scheme: 'header', header: 'host' }],
    ['Cookie header', { scheme: 'header', header: 'Cookie' }],
    ['Proxy-* header', { scheme: 'header', header: 'Proxy-Authorization' }],
    ['basic without username', { scheme: 'basic' }],
    ['basic username with colon', { scheme: 'basic', username: 'a:b' }],
    ['empty value', { value: '' }],
    ['value with newline', { value: 'abc\r\nX-Evil: 1' }],
    ['bad user id', { userId: 'nope' }],
    ...INJECTION_REFUSALS,
    ...ROUTE_REFUSALS,
  ])('refuses %s with InvalidArgument and writes nothing', async (_label, over) => {
    const { kv, fetchFn, logger, impl } = setup();
    const err = await impl.putSecret(put(over), platform).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(kv.size).toBe(0);
    expect(
      JSON.stringify([String(err), logger.info.mock.calls, logger.warn.mock.calls]),
    ).not.toContain(VALUE);
  });

  it.each(BLOCKED_HEADERS.flatMap((name) => [[name], [mixedCase(name)]]))(
    'refuses the blocked header %s with InvalidArgument and writes nothing',
    async (header) => {
      const { kv, fetchFn, impl } = setup();
      expect(await codeOf(impl.putSecret(put({ scheme: 'header', header }), platform))).toBe(
        Code.InvalidArgument,
      );
      expect(fetchFn).not.toHaveBeenCalled();
      expect(kv.size).toBe(0);
    },
  );

  it.each(['Authorization', 'X-Api-Key'])('accepts the header %s', async (header) => {
    const { kv, impl } = setup();
    await impl.putSecret(put({ scheme: 'header', header }), platform);
    expect(kv.get(credPath('github'))).toEqual({ header, value: VALUE, host: HOST });
  });

  it('accepts a host of exactly the length limit', async () => {
    const { kv, impl } = setup();
    const host = hostOfLength(MAX_HOST_LENGTH);
    expect(host).toHaveLength(MAX_HOST_LENGTH);
    await impl.putSecret(put({ host }), platform);
    expect(kv.get(hostPath(host))).toEqual({ handle: 'user.github', routes: [stored()] });
  });

  it('accepts a second secret on the same host and writes the whole route list', async () => {
    const { kv, impl } = setup();
    const routes = [route(), route({ handle: 'user.other', prefixes: ['/x'], agents: [AGENT] })];
    await impl.putSecret(put(), platform);
    await impl.putSecret(put({ name: 'other', routes }), platform);
    expect(kv.has(credPath('other'))).toBe(true);
    expect(kv.get(hostPath(HOST))).toEqual({
      handle: 'user.github',
      routes: [stored(), stored({ handle: 'user.other', prefixes: ['/x'], agents: [AGENT] })],
    });
  });

  it('accepts routes that share a prefix but serve disjoint agents', async () => {
    const { kv, impl } = setup();
    const routes = [
      route({ prefixes: ['/a'], agents: [AGENT] }),
      route({ handle: 'user.other', prefixes: ['/a'], agents: [AGENT_2] }),
    ];
    await impl.putSecret(put({ routes }), platform);
    expect(kv.has(hostPath(HOST))).toBe(true);
  });

  it('replaces the value when the same name is re-put for the same host', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    await impl.putSecret(put({ value: 'fake-new-value' }), platform);
    expect(kv.get(credPath('github'))).toEqual({
      header: 'Authorization',
      value: 'Bearer fake-new-value',
      host: HOST,
    });
  });

  it('maps a Vault failure to Unavailable without leaking the value', async () => {
    const { fetchFn, logger, impl } = setup();
    fetchFn.mockImplementation(async () => new Response('boom', { status: 500 }));
    const err = await impl.putSecret(put(), platform).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.Unavailable);
    expect(
      JSON.stringify([String(err), logger.info.mock.calls, logger.warn.mock.calls]),
    ).not.toContain(VALUE);
  });

  it('logs the outcome without the value', async () => {
    const { logger, impl } = setup();
    await impl.putSecret(put(), platform);
    expect(logger.info).toHaveBeenCalled();
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(VALUE);
  });

  it('logs handle and host but never prefixes, agents or the value', async () => {
    const { logger, impl } = setup();
    await impl.putSecret(
      put({ routes: [route({ prefixes: [SECRET_PATH], agents: [AGENT] })] }),
      platform,
    );
    const logs = logsOf(logger);
    expect(logs).toContain('user.github');
    expect(logs).toContain(HOST);
    for (const hidden of [SECRET_PATH, AGENT, VALUE]) expect(logs).not.toContain(hidden);
  });
});

describe('UserSecrets.DeleteSecret', () => {
  it('removes the record and the host index, and is idempotent', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    await impl.deleteSecret(del('github'), platform);
    expect(kv.size).toBe(0);
    await expect(impl.deleteSecret(del('github'), platform)).resolves.toEqual({});
  });

  it('leaves a host index that belongs to another secret', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    kv.set(credPath('stale'), { header: 'Authorization', value: 'Bearer x', host: HOST });
    await impl.deleteSecret(del('stale', [route()]), platform);
    expect(kv.get(hostPath(HOST))).toEqual({ handle: 'user.github', routes: [stored()] });
  });

  it('refuses conflicting remaining routes and keeps the record', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    const routes = [route(), route({ handle: 'user.other' })];
    expect(await codeOf(impl.deleteSecret(del('github', routes), platform))).toBe(
      Code.InvalidArgument,
    );
    expect(kv.has(credPath('github'))).toBe(true);
  });

  it('refuses a bad name with InvalidArgument', async () => {
    const { impl } = setup();
    expect(await codeOf(impl.deleteSecret(del('../x'), platform))).toBe(Code.InvalidArgument);
  });
});

describe('UserSecrets.PutHostRoutes', () => {
  it('rewrites the host index', async () => {
    const { kv, impl } = setup();
    const routes = [route({ prefixes: ['/a'], respectExistingAuth: true, askEachTime: true })];
    await expect(impl.putHostRoutes(putRoutes({ routes }), platform)).resolves.toEqual({});
    expect(kv.get(hostPath(HOST))).toEqual({
      routes: [stored({ prefixes: ['/a'], respect_existing_auth: true, ask_each_time: true })],
    });
  });

  it('removes the index when the route list is empty', async () => {
    const { kv, impl } = setup();
    await impl.putHostRoutes(putRoutes(), platform);
    await impl.putHostRoutes(putRoutes({ routes: [] }), platform);
    expect(kv.has(hostPath(HOST))).toBe(false);
  });

  it.each([
    ['bad user id', { userId: 'nope' }],
    ['bad host', { host: 'A.example.com' }],
    ...ROUTE_REFUSALS,
  ])('refuses %s with InvalidArgument and writes nothing', async (_label, over) => {
    const { kv, fetchFn, impl } = setup();
    expect(await codeOf(impl.putHostRoutes(putRoutes(over), platform))).toBe(Code.InvalidArgument);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(kv.size).toBe(0);
  });

  it('logs the host but never prefixes or agents', async () => {
    const { logger, impl } = setup();
    await impl.putHostRoutes(
      putRoutes({ routes: [route({ prefixes: [SECRET_PATH], agents: [AGENT] })] }),
      platform,
    );
    const logs = logsOf(logger);
    expect(logs).toContain(HOST);
    for (const hidden of [SECRET_PATH, AGENT]) expect(logs).not.toContain(hidden);
  });
});

describe('UserSecrets caller allowlist', () => {
  it('refuses any caller other than platform-api before touching Vault', async () => {
    const { fetchFn, impl } = setup();
    expect(await codeOf(impl.putSecret(put(), other))).toBe(Code.PermissionDenied);
    expect(await codeOf(impl.deleteSecret(del('github'), other))).toBe(Code.PermissionDenied);
    expect(await codeOf(impl.putHostRoutes(putRoutes(), other))).toBe(Code.PermissionDenied);
    expect(await codeOf(impl.getPublicValues(getValues(), other))).toBe(Code.PermissionDenied);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
