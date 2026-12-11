import { describe, expect, it } from 'vitest';
import fixture from '../../../packages/api-contract/src/host-index.fixture.json' with { type: 'json' };
import type { HostRoute } from './vault.js';
import { StaleHostWriteError } from './vault-hosts.js';
import { HOST, UID, pathVault } from './vault-hosts.test.helpers.js';

const SECRET = 'sk-ant-super-secret';
const NEWER = 2_000;
const OLDER = 1_000;
const routed = fixture.routed.routes as HostRoute[];
const inject = { header: 'Authorization', value: SECRET };

describe('a stale write and the credential record (#124)', () => {
  /** A fixture whose `nth` matching call after `arm()` waits until `release()`. */
  function holdFirst(match: (path: string, method: string) => boolean, nth = 1) {
    let armed = false;
    let seen = 0;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = (): void => undefined;
    const atCall = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const vault = pathVault(async (path, method) => {
      if (!armed || !match(path, method)) return;
      seen += 1;
      if (seen !== nth) return;
      armed = false;
      reached();
      await held;
    });
    return { ...vault, arm: () => (armed = true), atCall, release: () => release() };
  }

  it('a refused older put takes back the credential it created after a newer delete (#124)', async () => {
    const credPath = `users/${UID}/creds/gh`;
    const v = holdFirst((path, method) => path === credPath && method === 'GET');
    await v.store.putUserSecret(UID, 'gh', HOST, inject, routed, { generation: 500 });
    v.arm();
    const old = { header: 'Authorization', value: 'Bearer OLD-VALUE' };
    const a = v.store.putUserSecret(UID, 'gh', HOST, old, routed, { generation: OLDER });
    const aOutcome = a.then(
      () => 'written',
      (err: unknown) => err,
    );
    await v.atCall; // A passed the index check and is about to read the credential
    await v.store.deleteUserSecret(UID, 'gh', [], { generation: NEWER });
    v.release();
    expect(await aOutcome).toBeInstanceOf(StaleHostWriteError);
    expect(v.docs.has(credPath)).toBe(false);
    expect(v.index()).toEqual({ routes: [], generation: NEWER });
  });

  it('a refused older put leaves a newer writer’s credential alone (#124)', async () => {
    const credPath = `users/${UID}/creds/gh`;
    const indexPath = `users/${UID}/hosts/${HOST}`;
    const v = holdFirst((path, method) => path === indexPath && method === 'POST');
    v.arm();
    const old = { header: 'Authorization', value: 'Bearer OLD-VALUE' };
    const fresh = { header: 'Authorization', value: 'Bearer NEW-VALUE' };
    const a = v.store.putUserSecret(UID, 'gh', HOST, old, routed, { generation: OLDER });
    const aOutcome = a.then(
      () => 'written',
      (err: unknown) => err,
    );
    await v.atCall; // A has stored its credential and is about to write the index
    await v.store.putUserSecret(UID, 'gh', HOST, fresh, routed, { generation: NEWER });
    v.release();
    expect(await aOutcome).toBeInstanceOf(StaleHostWriteError);
    expect(v.docs.get(credPath)).toMatchObject({ ...fresh, generation: NEWER });
    expect(v.index()).toMatchObject({ routes: routed, generation: NEWER });
  });

  it('an older delete cannot remove a credential a newer put stored (#124)', async () => {
    const credPath = `users/${UID}/creds/gh`;
    const indexPath = `users/${UID}/hosts/${HOST}`;
    const v = holdFirst((path, method) => path === indexPath && method === 'POST');
    await v.store.putUserSecret(UID, 'gh', HOST, inject, routed, { generation: 500 });
    v.arm();
    const fresh = { header: 'Authorization', value: 'Bearer NEW-VALUE' };
    const put = v.store.putUserSecret(UID, 'gh', HOST, fresh, routed, { generation: NEWER });
    await v.atCall; // the newer put stored its credential and waits to write the index
    await expect(
      v.store.deleteUserSecret(UID, 'gh', [], { generation: OLDER }),
    ).rejects.toBeInstanceOf(StaleHostWriteError);
    v.release();
    await put;
    expect(v.docs.get(credPath)).toMatchObject({ ...fresh, generation: NEWER });
    expect(v.index()).toMatchObject({ routes: routed, generation: NEWER });
  });

  it('an older delete re-judges the credential right before removing it (#124)', async () => {
    const credPath = `users/${UID}/creds/gh`;
    // the 2nd read of the credential is the delete's check right before it removes it
    const v = holdFirst((path, method) => path === credPath && method === 'GET', 2);
    await v.store.putUserSecret(UID, 'gh', HOST, inject, routed, { generation: 500 });
    v.arm();
    const del = v.store.deleteUserSecret(UID, 'gh', [], { generation: OLDER });
    const delOutcome = del.then(
      () => 'removed',
      (err: unknown) => err,
    );
    await v.atCall; // the delete wrote its index and is about to remove the credential
    const fresh = { header: 'Authorization', value: 'Bearer NEW-VALUE' };
    await v.store.putUserSecret(UID, 'gh', HOST, fresh, routed, { generation: NEWER });
    v.release();
    expect(await delOutcome).toBeInstanceOf(StaleHostWriteError);
    expect(v.docs.get(credPath)).toMatchObject({ ...fresh, generation: NEWER });
    expect(v.index()).toMatchObject({ routes: routed, generation: NEWER });
  });

  it('a delete without a generation still removes the credential', async () => {
    const { store, docs } = pathVault();
    await store.putUserSecret(UID, 'gh', HOST, inject, routed, { generation: NEWER });
    await store.deleteUserSecret(UID, 'gh', []);
    expect(docs.has(`users/${UID}/creds/gh`)).toBe(false);
  });
});
