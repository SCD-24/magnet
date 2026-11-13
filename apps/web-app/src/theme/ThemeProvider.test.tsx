import { act, render, screen, waitFor } from '@testing-library/react';
import type { Theme } from '@magnet/api-contract';
import type { PreferencesApi } from './preferencesApi';
import { ThemeProvider, useTheme } from './ThemeProvider';
import { THEME_HINT_KEY } from './themeHint';

function Probe(): React.JSX.Element {
  const { theme, setTheme, saving, error } = useTheme();
  return (
    <div>
      <span data-testid="theme">{theme}</span>
      <span data-testid="saving">{String(saving)}</span>
      <span data-testid="error">{error ?? ''}</span>
      <button onClick={() => setTheme('dark')}>dark</button>
      <button onClick={() => setTheme('light')}>light</button>
    </div>
  );
}

function fakeApi(get: () => Promise<Theme>, put: (t: Theme) => Promise<Theme>): PreferencesApi {
  return { get: jest.fn(get), put: jest.fn(put) };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function pickTheme(label: string): Promise<void> {
  return act(async () => screen.getByText(label).click());
}

function text(id: string): string | null {
  return screen.getByTestId(id).textContent;
}

const root = document.documentElement;

afterEach(() => {
  delete root.dataset.theme;
  window.localStorage.clear();
});

describe('ThemeProvider', () => {
  it('applies the hint on first render, then the server value once ready', async () => {
    window.localStorage.setItem(THEME_HINT_KEY, 'light');
    const api = fakeApi(
      async () => 'dark',
      async (t) => t,
    );
    const view = render(
      <ThemeProvider api={api} ready={false}>
        <Probe />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('theme').textContent).toBe('light');
    expect(root.dataset.theme).toBe('light');
    expect(api.get).not.toHaveBeenCalled();
    view.rerender(
      <ThemeProvider api={api} ready>
        <Probe />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('theme').textContent).toBe('dark'));
    expect(root.dataset.theme).toBe('dark');
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('applies a change at once and keeps it when the save succeeds', async () => {
    const api = fakeApi(
      async () => 'auto',
      async (t) => t,
    );
    render(
      <ThemeProvider api={api} ready={false}>
        <Probe />
      </ThemeProvider>,
    );
    await act(async () => screen.getByText('dark').click());
    expect(api.put).toHaveBeenCalledWith('dark');
    expect(screen.getByTestId('theme').textContent).toBe('dark');
    expect(screen.getByTestId('error').textContent).toBe('');
  });

  it('reverts and exposes an error when the save fails', async () => {
    const api = fakeApi(
      async () => 'auto',
      async () => Promise.reject(new Error('nope')),
    );
    render(
      <ThemeProvider api={api} ready={false}>
        <Probe />
      </ThemeProvider>,
    );
    await act(async () => screen.getByText('dark').click());
    expect(screen.getByTestId('theme').textContent).toBe('auto');
    expect(root.hasAttribute('data-theme')).toBe(false);
    expect(screen.getByTestId('error').textContent).toBe('nope');
    expect(screen.getByTestId('saving').textContent).toBe('false');
  });

  it('keeps a pick made while the initial load is in flight', async () => {
    const get = deferred<Theme>();
    const api = fakeApi(
      () => get.promise,
      async (t) => t,
    );
    render(
      <ThemeProvider api={api} ready>
        <Probe />
      </ThemeProvider>,
    );
    await pickTheme('dark');
    await act(async () => get.resolve('light'));
    expect(text('theme')).toBe('dark');
    expect(root.dataset.theme).toBe('dark');
  });

  describe('two quick picks', () => {
    function setup() {
      const puts = [deferred<Theme>(), deferred<Theme>()];
      const api = fakeApi(
        async () => 'auto',
        (t) => puts[t === 'dark' ? 0 : 1].promise,
      );
      render(
        <ThemeProvider api={api} ready={false}>
          <Probe />
        </ThemeProvider>,
      );
      return puts;
    }

    it('ignores a stale failure that lands after the latest save succeeded', async () => {
      const puts = setup();
      await pickTheme('dark');
      await pickTheme('light');
      await act(async () => puts[1].resolve('light'));
      expect(text('saving')).toBe('false');
      await act(async () => puts[0].reject(new Error('stale')));
      expect(text('theme')).toBe('light');
      expect(root.dataset.theme).toBe('light');
      expect(text('error')).toBe('');
      expect(text('saving')).toBe('false');
    });

    it('keeps saving until the latest save settles', async () => {
      const puts = setup();
      await pickTheme('dark');
      await pickTheme('light');
      await act(async () => puts[0].reject(new Error('stale')));
      expect(text('theme')).toBe('light');
      expect(text('error')).toBe('');
      expect(text('saving')).toBe('true');
      await act(async () => puts[1].resolve('light'));
      expect(text('saving')).toBe('false');
    });

    it('reverts to the last confirmed theme when the latest save fails', async () => {
      const puts = setup();
      await pickTheme('dark');
      await pickTheme('light');
      await act(async () => puts[0].resolve('dark'));
      await act(async () => puts[1].reject(new Error('late')));
      expect(text('theme')).toBe('dark');
      expect(text('error')).toBe('late');
      expect(text('saving')).toBe('false');
    });
  });
});

describe('useTheme without a provider', () => {
  it('returns the safe default and setTheme is a no-op', () => {
    render(<Probe />);
    expect(screen.getByTestId('theme').textContent).toBe('auto');
    expect(screen.getByTestId('saving').textContent).toBe('false');
    expect(() => screen.getByText('dark').click()).not.toThrow();
    expect(screen.getByTestId('theme').textContent).toBe('auto');
  });
});
