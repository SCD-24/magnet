import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SettingsOpenerProvider } from '../settingsOpener';
import { resetSkewState, setSkew } from './skewState';
import { VERSION_BANNER_DISMISSED_KEY, VersionBanner } from './VersionBanner';
import type { Skew } from './skew';

const TEXT = "Magnet's server is out of date, so some features may not work.";

function show(skew: Skew, reload = jest.fn(), open = jest.fn()) {
  setSkew(skew);
  const view = render(
    <SettingsOpenerProvider value={open}>
      <VersionBanner reload={reload} />
    </SettingsOpenerProvider>,
  );
  return { ...view, reload, open };
}

afterEach(() => {
  resetSkewState();
  window.sessionStorage.clear();
  jest.restoreAllMocks();
});

describe('VersionBanner', () => {
  it('renders nothing when the builds match', () => {
    const { container } = show('none');
    expect(container).toBeEmptyDOMElement();
  });

  it('offers a reload when the web build is older', async () => {
    const { reload } = show('web_older');
    expect(screen.getByRole('status')).toHaveTextContent(TEXT);
    expect(screen.queryByRole('button', { name: 'How to update' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('opens Settings at the update steps when the server is older', () => {
    const { open } = show('server_older');
    expect(screen.getByRole('status')).toHaveTextContent(TEXT);
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'How to update' }));
    expect(open).toHaveBeenCalledWith({ tab: 'about', row: 'about-update' });
  });

  it('follows skew changes while mounted', () => {
    const { container } = show('none');
    act(() => setSkew('server_older'));
    expect(screen.getByRole('status')).toHaveTextContent(TEXT);
    act(() => setSkew('none'));
    expect(container).toBeEmptyDOMElement();
  });

  it('stays dismissed for the browser session, across a remount', () => {
    const { unmount } = show('server_older');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(window.sessionStorage.getItem(VERSION_BANNER_DISMISSED_KEY)).toBe('1');
    unmount();
    show('server_older');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('still shows and dismisses when storage throws', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    show('web_older');
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  describe('Reload with a service worker', () => {
    const swKey = 'serviceWorker';
    const cachesKey = 'caches';

    function install(target: object, key: string, value: unknown): void {
      Object.defineProperty(target, key, { value, configurable: true, writable: true });
    }

    function remove(target: object, key: string): void {
      Reflect.deleteProperty(target, key);
    }

    afterEach(() => {
      remove(navigator, swKey);
      remove(globalThis, cachesKey);
    });

    function fakeRegistration(order: string[], update = async () => {}) {
      return {
        update: jest.fn(async () => {
          order.push('update');
          await update();
        }),
        unregister: jest.fn(async () => {
          order.push('unregister');
          return true;
        }),
      };
    }

    function fakeCaches(order: string[]) {
      return {
        keys: jest.fn(async () => ['workbox-precache-v2', 'other']),
        delete: jest.fn(async (key: string) => {
          order.push('delete:' + key);
          return true;
        }),
      };
    }

    async function clickReload(reload: jest.Mock) {
      show('web_older', reload);
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    }

    it('updates the registration and clears every cache before reloading', async () => {
      const order: string[] = [];
      const registration = fakeRegistration(order);
      install(navigator, swKey, { getRegistration: jest.fn(async () => registration) });
      const cacheStorage = fakeCaches(order);
      install(globalThis, cachesKey, cacheStorage);
      const reload = jest.fn(() => order.push('reload'));
      await clickReload(reload);
      expect(order).toEqual([
        'update',
        'delete:workbox-precache-v2',
        'delete:other',
        'unregister',
        'reload',
      ]);
    });

    it('reloads when the browser has no service worker or cache support', async () => {
      remove(navigator, swKey);
      remove(globalThis, cachesKey);
      const reload = jest.fn();
      await clickReload(reload);
    });

    it('still reloads when update() rejects', async () => {
      const order: string[] = [];
      const registration = fakeRegistration(order, async () => {
        throw new Error('offline');
      });
      install(navigator, swKey, { getRegistration: jest.fn(async () => registration) });
      install(globalThis, cachesKey, fakeCaches(order));
      const reload = jest.fn(() => order.push('reload'));
      await clickReload(reload);
      expect(order.at(-1)).toBe('reload');
      expect(order).toContain('delete:workbox-precache-v2');
    });

    it('still reloads when getRegistration and caches throw', async () => {
      install(navigator, swKey, {
        getRegistration: jest.fn(() => {
          throw new Error('denied');
        }),
      });
      install(globalThis, cachesKey, {
        keys: jest.fn(async () => {
          throw new Error('denied');
        }),
      });
      await clickReload(jest.fn());
    });

    it('reloads after a timeout when the service worker never answers', async () => {
      jest.useFakeTimers();
      try {
        install(navigator, swKey, { getRegistration: jest.fn(() => new Promise(() => {})) });
        install(globalThis, cachesKey, { keys: jest.fn(() => new Promise(() => {})) });
        const reload = jest.fn();
        show('web_older', reload);
        fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10_000);
        });
        expect(reload).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
