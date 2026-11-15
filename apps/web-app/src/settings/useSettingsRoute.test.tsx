import { act, renderHook } from '@testing-library/react';
import { useSettingsRoute } from './useSettingsRoute';

function go(url: string): void {
  window.history.replaceState({}, '', url);
}

function mount(enabled = true) {
  return renderHook(() => useSettingsRoute(enabled));
}

const here = (): string => window.location.pathname + window.location.search + window.location.hash;

beforeEach(() => go('/'));

describe('legacy redirects', () => {
  const cases: Array<[string, string, string]> = [
    ['/system', '/settings/agent-guidance', 'agent-guidance'],
    ['/computer', '/settings/shared-computer', 'shared-computer'],
    ['/admin', '/settings/people', 'people'],
    ['/agents', '/settings/agents', 'agents'],
    ['/skills', '/settings/skills', 'skills'],
    ['/tools', '/settings/tools', 'tools'],
    ['/connections', '/settings/connections', 'connections'],
    ['/brain', '/settings/lessons', 'lessons'],
    ['/settings', '/settings/account', 'account'],
    ['/settings#appearance', '/settings/appearance', 'appearance'],
    ['/settings#about-app', '/settings/about', 'about'],
    ['/settings#unknown', '/settings/account', 'account'],
  ];
  it.each(cases)('%s replaces with %s, keeping query and hash', (from, to, page) => {
    const [path, hash = ''] = from.split('#');
    go(`${path}?x=1${hash ? `#${hash}` : ''}`);
    const length = window.history.length;
    const { result } = mount();
    expect(here()).toBe(`${to}?x=1${hash ? `#${hash}` : ''}`);
    expect(window.history.length).toBe(length);
    expect(result.current.page).toBe(page);
  });

  it('keeps a lesson hash on /brain', () => {
    go('/brain#lesson-abc');
    const { result } = mount();
    expect(here()).toBe('/settings/lessons#lesson-abc');
    expect(result.current.page).toBe('lessons');
  });

  it('redirects on popstate without adding history', () => {
    const { result } = mount();
    const length = window.history.length;
    act(() => {
      go('/system?y=2');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(here()).toBe('/settings/agent-guidance?y=2');
    expect(window.history.length).toBe(length);
    expect(result.current.page).toBe('agent-guidance');
  });

  it('leaves unrelated paths alone', () => {
    go('/chat/1');
    const { result } = mount();
    expect(here()).toBe('/chat/1');
    expect(result.current.page).toBeUndefined();
  });
});

describe('disabled session', () => {
  it('ignores the path and does not rewrite it', () => {
    go('/settings/skills');
    expect(mount(false).result.current.page).toBeUndefined();
    go('/brain');
    expect(mount(false).result.current.page).toBeUndefined();
    expect(here()).toBe('/brain');
  });
});

describe('show and hide', () => {
  it('show pushes the page path and hash', () => {
    const { result } = mount();
    const length = window.history.length;
    act(() => result.current.show('account', 'web-search'));
    expect(here()).toBe('/settings/account#web-search');
    expect(window.history.length).toBe(length + 1);
    expect(result.current.page).toBe('account');
  });

  it('show on the current address pushes nothing', () => {
    go('/settings/tools');
    const { result } = mount();
    const length = window.history.length;
    act(() => result.current.show('tools'));
    expect(window.history.length).toBe(length);
  });

  it('hide pushes / and focuses the account menu trigger', () => {
    const trigger = document.createElement('button');
    trigger.setAttribute('data-account-menu-trigger', '');
    document.body.append(trigger);
    go('/settings/skills');
    const { result } = mount();
    act(() => result.current.hide());
    expect(here()).toBe('/');
    expect(result.current.page).toBeUndefined();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('back and forward follow the address', async () => {
    const { result } = mount();
    act(() => result.current.show('skills'));
    act(() => result.current.show('tools'));
    expect(result.current.page).toBe('tools');
    await act(async () => {
      window.history.back();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(result.current.page).toBe('skills');
    await act(async () => {
      window.history.forward();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(result.current.page).toBe('tools');
  });
});
