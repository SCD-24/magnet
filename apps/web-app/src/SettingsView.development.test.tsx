import { render, screen } from '@testing-library/react';
import { DEV_SETTINGS } from '@magnet/api-contract/dev-settings';
import type { DevelopmentApi } from './development/developmentApi';
import type { PageViewsProps } from './PageViews';
import { SettingsView, availableSettingsPages, settingsShown } from './SettingsView';

function fakeClient(): DevelopmentApi {
  return {
    get: jest.fn().mockResolvedValue({ values: {} }),
    put: jest.fn(),
    getAgent: jest.fn(),
    putAgent: jest.fn(),
    getStandards: jest.fn().mockResolvedValue({}),
    putStandards: jest.fn(),
    getAgentStandards: jest.fn().mockResolvedValue({}),
    putAgentStandards: jest.fn(),
  };
}

function propsFor(extra: Partial<PageViewsProps>, page = 'development'): PageViewsProps {
  return {
    session: { agents: [], archivedAgents: [], defaultAgentId: null, isAdmin: false },
    auth: { stepUp: jest.fn() },
    onUnauthorized: jest.fn(),
    settingsRoute: { page, show: jest.fn(), hide: jest.fn(), leave: jest.fn() },
    ...extra,
  } as unknown as PageViewsProps;
}

describe('the Development settings page', () => {
  it('is offered only with the client and the probe saying on', () => {
    const development = fakeClient();
    const offered = (extra: Partial<PageViewsProps>) =>
      availableSettingsPages(propsFor(extra)).includes('development');
    expect(offered({ development, developmentOn: true })).toBe(true);
    expect(offered({ development, developmentOn: false })).toBe(false);
    expect(offered({ development })).toBe(false);
    expect(offered({ developmentOn: true })).toBe(false);
  });

  it('renders at /settings/development when it is offered', async () => {
    const props = propsFor({ development: fakeClient(), developmentOn: true });
    expect(settingsShown(props)).toBe(true);
    render(<SettingsView {...props} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Development' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Development' })).toHaveAttribute(
      'href',
      '/settings/development',
    );
    expect(await screen.findByText(DEV_SETTINGS.require_gate.label)).toBeVisible();
  });

  it.each([
    ['the probe says off', { development: fakeClient(), developmentOn: false }],
    ['there is no client', { developmentOn: true }],
  ])('renders nothing at /settings/development when %s', (_name, extra) => {
    const props = propsFor(extra);
    expect(settingsShown(props)).toBe(false);
    const { container } = render(<SettingsView {...props} />);
    expect(container).toBeEmptyDOMElement();
  });
});
