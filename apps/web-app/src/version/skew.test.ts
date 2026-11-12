import { act, renderHook, waitFor } from '@testing-library/react';
import { useSession } from '../useSession';
import { compareBuilds, type BuildInfo } from './skew';
import {
  getSkew,
  getWebBuild,
  resetSkew,
  resetSkewState,
  setSkew,
  setWebBuild,
  subscribeSkew,
} from './skewState';

const EARLY = '2026-01-01T00:00:00Z';
const LATE = '2026-02-01T00:00:00Z';

afterEach(() => resetSkewState());

describe('compareBuilds', () => {
  const web: BuildInfo = { version: 'w1', builtAt: EARLY };

  it.each<[string, BuildInfo, BuildInfo | undefined]>([
    ['the server build is absent', web, undefined],
    ['the web version is missing', { version: null, builtAt: EARLY }, { version: 's1' }],
    ['the web version is unknown', { version: 'unknown', builtAt: EARLY }, { version: 's1' }],
    ['the server version is unknown', web, { version: 'unknown', builtAt: LATE }],
    ['the server version is empty', web, { version: '', builtAt: LATE }],
    ['the versions are equal', web, { version: 'w1', builtAt: LATE }],
  ])('is none when %s', (_label, webBuild, server) => {
    expect(compareBuilds(webBuild, server)).toBe('none');
  });

  it('is web_older when the web build is earlier', () => {
    expect(compareBuilds(web, { version: 's1', builtAt: LATE })).toBe('web_older');
  });

  it('is server_older when the server build is earlier', () => {
    expect(compareBuilds({ version: 'w1', builtAt: LATE }, { version: 's1', builtAt: EARLY })).toBe(
      'server_older',
    );
  });

  it.each<[string, BuildInfo, BuildInfo]>([
    [
      'the web builtAt is missing',
      { version: 'w1', builtAt: null },
      { version: 's1', builtAt: LATE },
    ],
    ['the server builtAt is missing', web, { version: 's1' }],
    [
      'the web builtAt is unparseable',
      { version: 'w1', builtAt: 'soon' },
      { version: 's1', builtAt: LATE },
    ],
    ['the server builtAt is unparseable', web, { version: 's1', builtAt: 'later' }],
  ])('is server_older when %s', (_label, webBuild, server) => {
    expect(compareBuilds(webBuild, server)).toBe('server_older');
  });
});

describe('skewState', () => {
  it('notifies subscribers and resets the skew without clearing the web build', () => {
    const listener = jest.fn();
    const off = subscribeSkew(listener);
    setWebBuild({ version: 'w1', builtAt: EARLY });
    setSkew('web_older');
    expect(getSkew()).toBe('web_older');
    resetSkew();
    off();
    setSkew('server_older');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getWebBuild()).toEqual({ version: 'w1', builtAt: EARLY });
  });
});

/** Renders useSession with a controllable token and a getMe that returns `me`. */
function setupSession(me: object) {
  let change: (next: string | null) => void = () => undefined;
  const getMe = jest.fn().mockResolvedValue({ defaultAgentId: null, ...me });
  const api = {
    getMe,
    listAgents: jest.fn().mockResolvedValue({ agents: [], nextPageToken: null }),
  };
  const auth = {
    load: jest.fn().mockResolvedValue('tok'),
    onChange: jest.fn((cb: (next: string | null) => void) => {
      change = cb;
      return () => undefined;
    }),
  };
  const hook = renderHook(() => useSession(auth as never, api as never));
  return { hook, getMe, signOut: () => act(() => change(null)) };
}

describe('useSession skew', () => {
  it('sets the skew on load and resets it on sign-out', async () => {
    setWebBuild({ version: 'w1', builtAt: EARLY });
    const { hook, signOut } = setupSession({ server: { version: 's1', builtAt: LATE } });
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    expect(getSkew()).toBe('web_older');
    signOut();
    expect(hook.result.current.phase).toBe('signedOut');
    expect(getSkew()).toBe('none');
    expect(getWebBuild()).toEqual({ version: 'w1', builtAt: EARLY });
  });

  it('resets the skew when the session expires', async () => {
    setWebBuild({ version: 'w1', builtAt: LATE });
    const { hook } = setupSession({ server: { version: 's1', builtAt: EARLY } });
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    expect(getSkew()).toBe('server_older');
    act(() => hook.result.current.expire());
    expect(getSkew()).toBe('none');
  });

  it('stays none with one request when the Me has no server field', async () => {
    setWebBuild({ version: 'w1', builtAt: EARLY });
    const { hook, getMe } = setupSession({});
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    expect(getSkew()).toBe('none');
    expect(getMe).toHaveBeenCalledTimes(1);
  });
});
