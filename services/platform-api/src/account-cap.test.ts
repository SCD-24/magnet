import { afterEach, describe, expect, it } from 'vitest';
import { currentAccountCap, setAccountCapResolver } from './account-cap.js';

afterEach(() => setAccountCapResolver(undefined));

describe('currentAccountCap', () => {
  it('is 1 with no resolver registered', async () => {
    expect(await currentAccountCap()).toBe(1);
  });

  it('asks the registered resolver on every call', async () => {
    let cap = 3;
    setAccountCapResolver(() => Promise.resolve(cap));
    expect(await currentAccountCap()).toBe(3);
    cap = 5;
    expect(await currentAccountCap()).toBe(5);
    setAccountCapResolver(undefined);
    expect(await currentAccountCap()).toBe(1);
  });
});
