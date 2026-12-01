import { Code } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import {
  BLOCKED_HEADERS,
  HOST,
  PUBLIC_VALUE,
  VALUE,
  appId,
  codeOf,
  credPath,
  getValues,
  hostPath,
  injection,
  logsOf,
  MAX_NAME_LENGTH,
  MIN_SECRET_LENGTH,
  mixedCase,
  numbered,
  platform,
  put,
  putMany,
  setup,
  stored,
} from './secrets.test.helpers.js';

describe('UserSecrets.PutSecret', () => {
  it('writes exactly the injections record, ignoring header and value', async () => {
    const { kv, logger, impl } = setup();
    await impl.putSecret(putMany(undefined, { header: 'Host', value: 'ignored\n' }), platform);
    expect(JSON.stringify(kv.get(credPath('github')))).toBe(
      JSON.stringify({
        injections: [
          { in: 'header', name: 'X-App-Id', value: PUBLIC_VALUE, secret: false },
          { in: 'header', name: 'X-Api-Key', value: VALUE, secret: true },
        ],
        host: HOST,
      }),
    );
    expect(kv.get(hostPath(HOST))).toEqual({ handle: 'user.github', routes: [stored()] });
    for (const hidden of [VALUE, PUBLIC_VALUE]) expect(logsOf(logger)).not.toContain(hidden);
  });

  it('accepts injections at every limit', async () => {
    const { kv, impl } = setup();
    const injections = [
      ...numbered(2),
      appId({ name: 'a'.repeat(MAX_NAME_LENGTH), value: 'x' }),
      injection({ value: 'a'.repeat(MIN_SECRET_LENGTH) }),
    ];
    await impl.putSecret(putMany(injections), platform);
    expect(kv.has(credPath('github'))).toBe(true);
  });

  it.each(BLOCKED_HEADERS.flatMap((name) => [[name], [mixedCase(name)]]))(
    'refuses the blocked injection name %s and writes nothing',
    async (name) => {
      const { fetchFn, impl } = setup();
      const req = putMany([appId(), injection({ name })]);
      expect(await codeOf(impl.putSecret(req, platform))).toBe(Code.InvalidArgument);
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );
});

describe('UserSecrets.GetPublicValues', () => {
  it('returns only the public values of an injections record and logs no value', async () => {
    const { logger, impl } = setup();
    await impl.putSecret(putMany(), platform);
    const res = await impl.getPublicValues(getValues(), platform);
    expect(res).toEqual({ values: [{ name: 'X-App-Id', value: PUBLIC_VALUE }] });
    for (const hidden of [VALUE, PUBLIC_VALUE]) expect(logsOf(logger)).not.toContain(hidden);
  });

  it('returns an empty list for a single-header record', async () => {
    const { impl } = setup();
    await impl.putSecret(put(), platform);
    await expect(impl.getPublicValues(getValues(), platform)).resolves.toEqual({ values: [] });
  });

  it('answers NotFound when there is no record', async () => {
    const { impl } = setup();
    expect(await codeOf(impl.getPublicValues(getValues(), platform))).toBe(Code.NotFound);
  });

  it.each([
    ['bad user id', { userId: 'nope' }],
    ['bad name', { name: '../x' }],
  ])('refuses %s with InvalidArgument before touching Vault', async (_label, over) => {
    const { fetchFn, impl } = setup();
    expect(await codeOf(impl.getPublicValues(getValues(over), platform))).toBe(
      Code.InvalidArgument,
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('maps a Vault failure to Unavailable', async () => {
    const { fetchFn, impl } = setup();
    fetchFn.mockImplementation(async () => new Response('boom', { status: 500 }));
    expect(await codeOf(impl.getPublicValues(getValues(), platform))).toBe(Code.Unavailable);
  });
});
