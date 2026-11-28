import { describe, expect, it, vi } from 'vitest';
import {
  MAX_RENEW_INTERVAL_MS,
  MIN_RENEW_INTERVAL_MS,
  RETRY_INTERVAL_MS,
  nextRenewDelayMs,
  startTokenRenewal,
} from './vault-token-renew.js';

const TOKEN = 'hvs.super-secret-token';

const lease = (seconds: number, renewable = true): Response =>
  new Response(JSON.stringify({ auth: { lease_duration: seconds, renewable } }), { status: 200 });

/** A mocked Vault client and a manual clock: `fire()` runs the one scheduled callback. */
function setup(replies: (() => Response | Promise<Response>)[]) {
  const queue = [...replies];
  const fetchMock = vi.fn(async (...args: [string, RequestInit]) => {
    void args;
    const next = queue.shift();
    if (next === undefined) throw new Error('unexpected extra call');
    return next();
  });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let pending: (() => void) | undefined;
  const delays: number[] = [];
  const cancel = vi.fn(() => {
    pending = undefined;
  });
  const schedule = vi.fn((fn: () => void, ms: number) => {
    pending = fn;
    delays.push(ms);
    return cancel;
  });
  const clock = { ms: 1_000_000 };
  const renewal = startTokenRenewal({
    addr: 'https://vault:8210/',
    now: () => clock.ms,
    token: TOKEN,
    fetch: fetchMock as unknown as typeof fetch,
    logger: logger as never,
    schedule,
  });
  const fire = async (): Promise<void> => {
    const fn = pending;
    pending = undefined;
    fn?.();
    await Promise.resolve();
  };
  const settle = (): Promise<void> => new Promise((r) => setImmediate(r));
  return {
    renewal,
    clock,
    fetchMock,
    logger,
    delays,
    schedule,
    cancel,
    fire,
    settle,
    hasPending: () => pending !== undefined,
  };
}

describe('nextRenewDelayMs', () => {
  it('renews at half the lease, within the floor and the ceiling', () => {
    expect(nextRenewDelayMs(7_200)).toBe(3_600_000);
    expect(nextRenewDelayMs(10)).toBe(MIN_RENEW_INTERVAL_MS);
    expect(nextRenewDelayMs(2_160 * 3_600)).toBe(MAX_RENEW_INTERVAL_MS);
  });
});

describe('startTokenRenewal', () => {
  it('renews at once with the service token, and schedules the next renewal at half the lease', async () => {
    const t = setup([() => lease(7_200)]);
    await t.settle();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = t.fetchMock.mock.calls[0]!;
    expect(url).toBe('https://vault:8210/v1/auth/token/renew-self');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'X-Vault-Token': TOKEN });
    expect(init.redirect).toBe('error');
    expect(t.delays).toEqual([3_600_000]);
  });

  it('renews again when the timer fires, and keeps going', async () => {
    const t = setup([() => lease(7_200), () => lease(3_600)]);
    await t.settle();
    await t.fire();
    await t.settle();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
    expect(t.delays).toEqual([3_600_000, 1_800_000]);
    expect(t.hasPending()).toBe(true);
  });

  it('retries after a network error and after a 5xx, then carries on', async () => {
    const t = setup([
      () => Promise.reject(new TypeError('connect ECONNREFUSED')),
      () => new Response('{}', { status: 503 }),
      () => lease(7_200),
    ]);
    await t.settle();
    expect(t.delays).toEqual([RETRY_INTERVAL_MS]);
    await t.fire();
    await t.settle();
    expect(t.delays).toEqual([RETRY_INTERVAL_MS, RETRY_INTERVAL_MS]);
    await t.fire();
    await t.settle();
    expect(t.delays).toEqual([RETRY_INTERVAL_MS, RETRY_INTERVAL_MS, 3_600_000]);
    expect(t.logger.warn).toHaveBeenCalledTimes(2);
    expect(t.logger.error).not.toHaveBeenCalled();
  });

  it('retries when the reply has no lease', async () => {
    const t = setup([() => new Response('{"auth":null}', { status: 200 })]);
    await t.settle();
    expect(t.delays).toEqual([RETRY_INTERVAL_MS]);
  });

  it.each([400, 403])('stops with an error on a %i: retrying cannot help', async (status) => {
    const denied = (): Response => new Response('{"errors":["permission denied"]}', { status });
    // The first call is followed by one lookup-self (#1141); a later refusal is not.
    const t = setup([denied, denied]);
    await t.settle();
    expect(t.schedule).not.toHaveBeenCalled();
    expect(t.logger.error).toHaveBeenCalledTimes(1);
    expect(String(t.logger.error.mock.calls[0]![0])).toContain(String(status));
  });

  it('stops when the token is not renewable', async () => {
    const t = setup([() => lease(7_200, false)]);
    await t.settle();
    expect(t.schedule).not.toHaveBeenCalled();
    expect(String(t.logger.error.mock.calls[0]![0])).toContain('not renewable');
  });

  it('stop cancels the timer, and a renew call still in flight schedules nothing', async () => {
    const t = setup([() => lease(7_200)]);
    await t.settle();
    t.renewal.stop();
    expect(t.cancel).toHaveBeenCalledTimes(1);

    let release!: () => void;
    const late = setup([() => new Promise<Response>((r) => (release = () => r(lease(7_200))))]);
    late.renewal.stop();
    release();
    await late.settle();
    expect(late.schedule).not.toHaveBeenCalled();
  });

  it('never logs the token', async () => {
    const t = setup([
      () => Promise.reject(new Error(`boom ${TOKEN}`)),
      () => new Response('{}', { status: 403 }),
    ]);
    await t.settle();
    await t.fire();
    await t.settle();
    const logged = JSON.stringify([
      t.logger.debug.mock.calls,
      t.logger.info.mock.calls,
      t.logger.warn.mock.calls,
      t.logger.error.mock.calls,
    ]);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain('super-secret');
  });
});

describe('notReady (health after the loop stops, infosec I1 on #1112)', () => {
  it('is undefined while the loop runs, also after a transient failure', async () => {
    const t = setup([() => lease(7_200), () => new Response('{}', { status: 503 })]);
    await t.settle();
    expect(t.renewal.notReady()).toBeUndefined();
    await t.fire();
    await t.settle();
    t.clock.ms += 10 * 3_600_000;
    expect(t.renewal.notReady()).toBeUndefined();
  });

  it('after a 403 stays undefined until the last lease is over, then names the expiry', async () => {
    const t = setup([() => lease(7_200), () => new Response('{}', { status: 403 })]);
    await t.settle();
    await t.fire();
    await t.settle();
    expect(t.schedule).toHaveBeenCalledTimes(1);
    t.clock.ms += 7_200_000 - 1;
    expect(t.renewal.notReady()).toBeUndefined();
    t.clock.ms += 1;
    const reason = t.renewal.notReady();
    expect(reason).toContain('expired');
    expect(reason).toContain('403');
    expect(reason).not.toContain(TOKEN);
  });

  it('a token that is not renewable is not ready once its lease is over', async () => {
    const t = setup([() => lease(3_600, false)]);
    await t.settle();
    expect(t.renewal.notReady()).toBeUndefined();
    t.clock.ms += 3_600_000;
    expect(t.renewal.notReady()).toContain('not renewable');
  });

  describe('a refused first renew-self (a restarted pod, #1141)', () => {
    const refused =
      (status = 403): (() => Response) =>
      () =>
        new Response('{}', { status });
    const looked =
      (ttl: unknown): (() => Response) =>
      () =>
        new Response(JSON.stringify({ data: { ttl } }), { status: 200 });
    const urls = (t: ReturnType<typeof setup>): string[] =>
      t.fetchMock.mock.calls.map((c) => `${c[1].method ?? ''} ${c[0]}`);

    it.each([400, 403])(
      'a dead token (lookup-self %i too) is not ready at once',
      async (status) => {
        const t = setup([refused(), refused(status)]);
        await t.settle();
        expect(urls(t)).toEqual([
          'POST https://vault:8210/v1/auth/token/renew-self',
          'GET https://vault:8210/v1/auth/token/lookup-self',
        ]);
        const reason = t.renewal.notReady();
        expect(reason).toContain('expired');
        expect(reason).toContain('lookup-self');
        expect(reason).not.toContain(TOKEN);
        expect(t.schedule).not.toHaveBeenCalled();
      },
    );

    it('a token lookup-self still accepts is ready until its own TTL is over', async () => {
      const t = setup([refused(), looked(3_600)]);
      await t.settle();
      expect(t.renewal.notReady()).toBeUndefined();
      t.clock.ms += 3_600_000 - 1;
      expect(t.renewal.notReady()).toBeUndefined();
      t.clock.ms += 1;
      expect(t.renewal.notReady()).toContain('expired');
      expect(t.schedule).not.toHaveBeenCalled();
    });

    it.each([0, undefined, 'soon'])(
      'a TTL of %s (no expiry or unknown) stays ready',
      async (ttl) => {
        const t = setup([refused(), looked(ttl)]);
        await t.settle();
        t.clock.ms += 1_000 * 3_600_000;
        expect(t.renewal.notReady()).toBeUndefined();
      },
    );

    it('retries when lookup-self cannot be reached or answers 5xx, then decides', async () => {
      const t = setup([refused(), () => new Response('{}', { status: 503 }), refused(), refused()]);
      await t.settle();
      expect(t.renewal.notReady()).toBeUndefined();
      expect(t.delays).toEqual([RETRY_INTERVAL_MS]);
      await t.fire();
      await t.settle();
      expect(t.fetchMock).toHaveBeenCalledTimes(4);
      expect(t.renewal.notReady()).toContain('expired');
    });

    it('lookup-self is asked only on the first call: a later 403 keeps the lease rule', async () => {
      const t = setup([() => lease(7_200), refused()]);
      await t.settle();
      await t.fire();
      await t.settle();
      expect(urls(t).filter((u) => u.includes('lookup-self'))).toEqual([]);
    });

    it('a 5xx on the first renew-self does not call lookup-self', async () => {
      const t = setup([() => new Response('{}', { status: 503 })]);
      await t.settle();
      expect(urls(t)).toHaveLength(1);
      expect(t.renewal.notReady()).toBeUndefined();
    });
  });

  it('stop() on a running loop does not turn health red', async () => {
    const t = setup([() => lease(60)]);
    await t.settle();
    t.renewal.stop();
    t.clock.ms += 3_600_000;
    expect(t.renewal.notReady()).toBeUndefined();
  });
});
