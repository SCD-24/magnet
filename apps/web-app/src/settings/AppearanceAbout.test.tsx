import { render, screen } from '@testing-library/react';
import type { Api } from '../api';
import { AboutSection } from './AboutSection';
import { AppearanceSection } from './AppearanceSection';
import { NotificationsTab } from './NotificationsTab';

describe('Appearance and About sections', () => {
  it('renders the theme section with a stable id', () => {
    const { container } = render(<AppearanceSection />);
    expect(container.querySelector('section#appearance-theme')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Theme' })).toBeInTheDocument();
    expect(screen.getByText(/follows your device/)).toBeInTheDocument();
  });

  it('renders the about section with a stable id', () => {
    const { container } = render(<AboutSection />);
    expect(container.querySelector('section#about-app')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'About Magnet' })).toBeInTheDocument();
  });
});

describe('NotificationsTab', () => {
  it('shows the note and the per-agent region', () => {
    render(<NotificationsTab api={{} as Api} agents={[]} onUnauthorized={jest.fn()} />);
    expect(screen.getByText(/Notification settings are per agent/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Notifications per agent' })).toHaveAttribute(
      'id',
      'notifications-per-agent',
    );
  });
});
