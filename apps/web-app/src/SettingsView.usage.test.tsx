import { render, screen } from '@testing-library/react';
import type { PageViewsProps } from './PageViews';
import { SettingsView, availableSettingsPages, settingsShown } from './SettingsView';

function propsFor(extra: Partial<PageViewsProps> = {}): PageViewsProps {
  return {
    session: {
      agents: [{ id: 'A', handle: 'ann' }],
      archivedAgents: [],
      defaultAgentId: null,
      isAdmin: false,
    },
    api: { getAgentUsage: jest.fn().mockResolvedValue({ totals: { calls: 0 }, by_model: [] }) },
    auth: { stepUp: jest.fn() },
    onUnauthorized: jest.fn(),
    onOpenAgent: jest.fn(),
    settingsRoute: { page: 'usage', show: jest.fn(), hide: jest.fn(), leave: jest.fn() },
    ...extra,
  } as unknown as PageViewsProps;
}

describe('the Usage settings page', () => {
  it('is offered with the api and sits in the Agents group', async () => {
    const props = propsFor();
    expect(availableSettingsPages(props)).toContain('usage');
    expect(settingsShown(props)).toBe(true);
    render(<SettingsView {...props} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Usage' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Usage' })).toHaveAttribute('href', '/settings/usage');
    expect(await screen.findByText('No model calls in the last 30 days.')).toBeVisible();
  });

  it('is not offered without an api client', () => {
    expect(availableSettingsPages(propsFor({ api: undefined as never }))).not.toContain('usage');
  });
});
