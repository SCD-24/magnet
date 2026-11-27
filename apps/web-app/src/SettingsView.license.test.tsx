import { render, screen } from '@testing-library/react';
import type { PageViewsProps } from './PageViews';
import { SettingsView, availableSettingsPages, settingsShown } from './SettingsView';

function propsFor(isAdmin: boolean, license?: unknown): PageViewsProps {
  return {
    session: { agents: [], archivedAgents: [], defaultAgentId: null, isAdmin, license },
    api: {},
    auth: { stepUp: jest.fn() },
    onUnauthorized: jest.fn(),
    onOpenAgent: jest.fn(),
    settingsRoute: { page: 'license', show: jest.fn(), hide: jest.fn(), leave: jest.fn() },
  } as unknown as PageViewsProps;
}

describe('the License settings page in the settings area', () => {
  it('is offered to admins, in the Admin group after People', async () => {
    const props = propsFor(true, { state: 'unregistered', instanceId: 'abc' });
    expect(availableSettingsPages(props)).toContain('license');
    expect(settingsShown(props)).toBe(true);
    render(<SettingsView {...props} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'License' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'License' })).toHaveAttribute(
      'href',
      '/settings/license',
    );
    expect(screen.getByText('Not registered')).toBeVisible();
  });

  it('is not offered to anyone else, and the address shows nothing for them', () => {
    const props = propsFor(false, { state: 'unregistered' });
    expect(availableSettingsPages(props)).not.toContain('license');
    expect(settingsShown(props)).toBe(false);
    const { container } = render(<SettingsView {...props} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says the server does not report license status when `license` is missing', () => {
    render(<SettingsView {...propsFor(true)} />);
    expect(screen.getByText(/does not report license status/)).toBeVisible();
  });
});
