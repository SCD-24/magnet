import { fireEvent, render, screen, within } from '@testing-library/react';
import { SETTINGS_PAGES } from './settingsRoutes';
import { SettingsShell } from './SettingsShell';

const ALL = SETTINGS_PAGES.map((p) => p.id);

function setup(pages = ALL, current: (typeof ALL)[number] = 'account') {
  const onNavigate = jest.fn();
  const onChat = jest.fn();
  render(
    <SettingsShell pages={pages} current={current} onNavigate={onNavigate} onChat={onChat}>
      <p>Page body</p>
    </SettingsShell>,
  );
  return { onNavigate, onChat, nav: screen.getByRole('navigation', { name: 'Settings' }) };
}

describe('SettingsShell', () => {
  it('lists Chat first, then the groups in order', () => {
    const { nav } = setup();
    const labels = Array.from(nav.querySelectorAll('.settings-shell-group-label')).map(
      (el) => el.textContent,
    );
    expect(labels).toEqual(['You', 'Agents', 'Workspace', 'Admin', 'About']);
    expect(within(nav).getAllByRole('link')[0]).toHaveTextContent('← Chat');
    expect(screen.getByText('Page body')).toBeInTheDocument();
  });

  it('marks only the open page as current', () => {
    const { nav } = setup(ALL, 'tools');
    const current = nav.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent('Tools');
  });

  it('hides groups with no available page', () => {
    setup(ALL.filter((id) => id !== 'people'));
    expect(screen.queryByText('Admin')).toBeNull();
    expect(screen.queryByRole('link', { name: 'People' })).toBeNull();
  });

  it('navigates from any item to any other in one click', () => {
    for (const from of SETTINGS_PAGES) {
      for (const to of SETTINGS_PAGES) {
        const { onNavigate } = setup(ALL, from.id);
        const links = screen.getAllByRole('link', { name: to.label });
        fireEvent.click(links[links.length - 1]);
        expect(onNavigate).toHaveBeenCalledWith(to.id);
        document.body.innerHTML = '';
      }
    }
  });

  it('leaves modified clicks to the browser', () => {
    const { onNavigate } = setup();
    fireEvent.click(screen.getByRole('link', { name: 'Tools' }), { ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('calls onChat from the Chat link', () => {
    const { onChat } = setup();
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    expect(onChat).toHaveBeenCalledTimes(1);
  });
});
