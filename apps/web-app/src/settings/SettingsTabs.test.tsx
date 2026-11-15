import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { SettingsTabs } from './SettingsTabs';
import { SETTINGS_TABS, type SettingsTabId } from '../settingsLink';

const PANELS = {
  account: <p>acc</p>,
  appearance: <p>app</p>,
  about: <p>abo</p>,
};

function Harness({
  onSelect,
  orientation,
}: {
  onSelect?: (tab: SettingsTabId) => void;
  orientation?: 'vertical' | 'horizontal';
}) {
  const [active, setActive] = useState<SettingsTabId>('account');
  return (
    <SettingsTabs
      tabs={SETTINGS_TABS}
      active={active}
      panels={PANELS}
      orientation={orientation}
      onSelect={(tab) => {
        onSelect?.(tab);
        setActive(tab);
      }}
    />
  );
}

const tab = (name: string) => screen.getByRole('tab', { name });

describe('SettingsTabs', () => {
  it('renders a labelled tablist with roving tabindex and paired ids', () => {
    render(<Harness />);
    expect(screen.getByRole('tablist', { name: 'Settings sections' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Account',
      'Appearance',
      'About',
    ]);
    expect(screen.queryByRole('tab', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(tab('Account')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Account')).toHaveAttribute('tabindex', '0');
    expect(tab('About')).toHaveAttribute('aria-selected', 'false');
    expect(tab('About')).toHaveAttribute('tabindex', '-1');
    expect(tab('About')).toHaveAttribute('aria-controls', 'settings-panel-about');
    const panel = document.getElementById('settings-panel-about') as HTMLElement;
    expect(panel).toHaveAttribute('role', 'tabpanel');
    expect(panel).toHaveAttribute('aria-labelledby', 'settings-tab-about');
    expect(tab('About')).toHaveAttribute('id', 'settings-tab-about');
  });

  it('keeps all panels mounted and shows only the active one', () => {
    render(<Harness />);
    expect(document.querySelectorAll('[role="tabpanel"]')).toHaveLength(3);
    expect(document.getElementById('settings-panel-account')).not.toHaveAttribute('hidden');
    expect(document.getElementById('settings-panel-about')).toHaveAttribute('hidden');
    expect(screen.getByText('abo')).toBeInTheDocument();
  });

  it('moves with Up/Down, wrapping at both ends, when vertical', () => {
    render(<Harness orientation="vertical" />);
    expect(screen.getByRole('tablist')).toHaveAttribute('aria-orientation', 'vertical');
    fireEvent.keyDown(tab('Account'), { key: 'ArrowUp' });
    expect(tab('About')).toHaveAttribute('aria-selected', 'true');
    expect(tab('About')).toHaveFocus();
    fireEvent.keyDown(tab('About'), { key: 'ArrowDown' });
    expect(tab('Account')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tab('Account'), { key: 'ArrowDown' });
    expect(tab('Appearance')).toHaveAttribute('aria-selected', 'true');
  });

  it('lays out horizontally at a 1280px desktop viewport by default', () => {
    window.matchMedia = jest.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }));
    try {
      render(<Harness />);
      const list = screen.getByRole('tablist');
      expect(list).toHaveAttribute('aria-orientation', 'horizontal');
      expect(list.style.flexDirection).toBe('row');
      expect(list.style.overflowX).toBe('auto');
      fireEvent.keyDown(tab('Account'), { key: 'ArrowRight' });
      expect(tab('Appearance')).toHaveAttribute('aria-selected', 'true');
    } finally {
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
  });

  it('keeps the column layout when vertical is requested', () => {
    render(<Harness orientation="vertical" />);
    expect(screen.getByRole('tablist').style.flexDirection).toBe('');
  });

  it('ignores Left/Right when vertical', () => {
    const onSelect = jest.fn();
    render(<Harness orientation="vertical" onSelect={onSelect} />);
    fireEvent.keyDown(tab('Account'), { key: 'ArrowRight' });
    fireEvent.keyDown(tab('Account'), { key: 'ArrowLeft' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('moves with Left/Right and ignores Up/Down when horizontal', () => {
    const onSelect = jest.fn();
    render(<Harness orientation="horizontal" onSelect={onSelect} />);
    expect(screen.getByRole('tablist')).toHaveAttribute('aria-orientation', 'horizontal');
    fireEvent.keyDown(tab('Account'), { key: 'ArrowDown' });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(tab('Account'), { key: 'ArrowLeft' });
    expect(tab('About')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tab('About'), { key: 'ArrowRight' });
    expect(tab('Account')).toHaveAttribute('aria-selected', 'true');
  });

  it('jumps with Home and End', () => {
    render(<Harness />);
    fireEvent.keyDown(tab('Account'), { key: 'End' });
    expect(tab('About')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tab('About'), { key: 'Home' });
    expect(tab('Account')).toHaveAttribute('aria-selected', 'true');
  });

  it('selects on click and ignores other keys', () => {
    const onSelect = jest.fn();
    render(<Harness onSelect={onSelect} />);
    fireEvent.keyDown(tab('Account'), { key: 'a' });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(tab('Appearance'));
    expect(onSelect).toHaveBeenCalledWith('appearance');
  });

  it('renders a custom tab list', () => {
    const tabs = [
      { id: 'one', label: 'One' },
      { id: 'two', label: 'Two' },
    ] as const;
    const onSelect = jest.fn();
    render(
      <SettingsTabs
        tabs={tabs}
        active="one"
        onSelect={onSelect}
        panels={{ one: <p>1</p>, two: <p>2</p> }}
      />,
    );
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['One', 'Two']);
    fireEvent.keyDown(tab('One'), { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenCalledWith('two');
  });
});
