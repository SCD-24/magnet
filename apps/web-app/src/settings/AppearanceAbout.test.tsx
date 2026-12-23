import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AboutSection } from './AboutSection';
import { AppearanceSection } from './AppearanceSection';
import { ThemeProvider } from '../theme/ThemeProvider';
import type { PreferencesApi } from '../theme/preferencesApi';
import { resetSkewState, setSkew, setWebBuild } from '../version/skewState';

function fakeApi(put: PreferencesApi['put']): PreferencesApi {
  return { get: jest.fn().mockResolvedValue('auto'), put };
}

describe('Appearance and About sections', () => {
  beforeEach(() => window.localStorage.clear());

  it('renders the theme radiogroup with Auto checked and no fetch outside a provider', () => {
    const fetchSpy = jest.fn();
    globalThis.fetch = fetchSpy;
    const { container } = render(<AppearanceSection />);
    expect(container.querySelector('section#appearance-theme')).not.toBeNull();
    expect(screen.queryByRole('heading', { name: 'Theme' })).toBeNull();
    expect(screen.getAllByText('Theme')).toHaveLength(1);
    expect(screen.getByRole('group', { name: 'Theme' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Auto' })).toBeChecked();
    expect(screen.getByText(/Auto follows your device/)).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('saves the chosen theme through the provider', async () => {
    const put = jest.fn().mockResolvedValue('dark');
    render(
      <ThemeProvider api={fakeApi(put)} ready={false}>
        <AppearanceSection />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(put).toHaveBeenCalledWith('dark');
    expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked();
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('shows a saving status while the save is pending', async () => {
    const put = jest.fn().mockReturnValue(new Promise(() => {}));
    render(
      <ThemeProvider api={fakeApi(put)} ready={false}>
        <AppearanceSection />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Light' }));
    expect(screen.getByRole('status')).toHaveTextContent('Saving');
  });

  it('shows an alert and reverts when the save fails', async () => {
    const put = jest.fn().mockRejectedValue(new Error('boom'));
    render(
      <ThemeProvider api={fakeApi(put)} ready={false}>
        <AppearanceSection />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(screen.getByRole('radio', { name: 'Auto' })).toBeChecked();
  });

  it('renders the about section with a stable id', () => {
    const { container } = render(<AboutSection />);
    expect(container.querySelector('section#about-app')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'About Magnet' })).toBeInTheDocument();
  });

  it('shows the self-host update steps at a stable id', () => {
    const { container } = render(<AboutSection />);
    const steps = container.querySelector('section#about-update');
    expect(steps).toHaveTextContent('docker compose up -d --build');
    expect(steps).toHaveTextContent('Kubernetes');
    expect(screen.getByRole('button', { name: 'Copy update command' })).toBeInTheDocument();
  });

  it('displays live build version and skew status', () => {
    setWebBuild({ version: '2.4.0', builtAt: '2026-12-20T10:00:00.000Z' });
    setSkew('web_older');
    render(<AboutSection />);
    expect(screen.getByText('2.4.0')).toBeInTheDocument();
    expect(screen.getByText(/Update available/)).toBeInTheDocument();
    resetSkewState();
  });
});
