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
    expect(labels).toEqual(['You', 'Agents', 'Workspace', 'Admin']);
    expect(within(nav).getAllByRole('link')[0]).toHaveTextContent('← Chat');
    expect(screen.getByText('Page body')).toBeInTheDocument();
  });

  it('shows About as the last link with no group heading', () => {
    const { nav } = setup();
    const links = within(nav).getAllByRole('link');
    expect(links[links.length - 1]).toHaveTextContent('About');
    expect(within(nav).queryByText('About', { selector: 'p' })).toBeNull();
    const aboutGroup = links[links.length - 1].parentElement;
    expect(aboutGroup?.querySelector('.settings-shell-group-label')).toBeNull();
    expect(aboutGroup?.querySelectorAll('a')).toHaveLength(1);
  });

  it('marks only the open page as current', () => {
    const { nav } = setup(ALL, 'tools');
    const current = nav.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent('Tools');
  });

  it('hides groups with no available page', () => {
    setup(ALL.filter((id) => id !== 'people' && id !== 'license'));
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

  it('searches across settings sections and jumps on Enter or click', () => {
    const { onNavigate } = setup();
    const input = screen.getByRole('searchbox', { name: 'Search settings' });
    fireEvent.change(input, { target: { value: 'secrets' } });
    const option = screen.getByRole('option', { name: /Secrets/ });
    expect(option).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onNavigate).toHaveBeenCalledWith('account', 'secrets');
    expect(input).toHaveValue('');
  });

  describe('narrow-screen nav row', () => {
    const proto = HTMLElement.prototype as { scrollIntoView?: unknown };
    const original = proto.scrollIntoView;
    afterEach(() => {
      proto.scrollIntoView = original;
    });

    it('scrolls the current link into view', () => {
      const scrollIntoView = jest.fn();
      proto.scrollIntoView = scrollIntoView;
      setup(ALL, 'tools');
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.instances[0]).toHaveTextContent('Tools');
    });

    it('does not throw where scrollIntoView is missing', () => {
      proto.scrollIntoView = undefined;
      expect(() => setup(ALL, 'tools')).not.toThrow();
    });

    it('shows no fade when nothing overflows', () => {
      const { nav } = setup();
      expect(nav).not.toHaveAttribute('data-fade-start');
      expect(nav).not.toHaveAttribute('data-fade-end');
    });

    it('fades the edges that have more links beyond them', () => {
      const { nav } = setup();
      Object.defineProperty(nav, 'scrollWidth', { configurable: true, value: 900 });
      Object.defineProperty(nav, 'clientWidth', { configurable: true, value: 375 });
      fireEvent.scroll(nav);
      expect(nav).not.toHaveAttribute('data-fade-start');
      expect(nav).toHaveAttribute('data-fade-end');
      nav.scrollLeft = 200;
      fireEvent.scroll(nav);
      expect(nav).toHaveAttribute('data-fade-start');
      expect(nav).toHaveAttribute('data-fade-end');
      nav.scrollLeft = 525;
      fireEvent.scroll(nav);
      expect(nav).toHaveAttribute('data-fade-start');
      expect(nav).not.toHaveAttribute('data-fade-end');
    });
  });
});
