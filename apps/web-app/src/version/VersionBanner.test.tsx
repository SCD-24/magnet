import { act, fireEvent, render, screen } from '@testing-library/react';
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

  it('offers a reload when the web build is older', () => {
    const { reload } = show('web_older');
    expect(screen.getByRole('status')).toHaveTextContent(TEXT);
    expect(screen.queryByRole('button', { name: 'How to update' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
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
});
