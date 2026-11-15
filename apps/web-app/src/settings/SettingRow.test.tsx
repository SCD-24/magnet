import { render, screen } from '@testing-library/react';
import { SettingRow } from './SettingRow';

describe('SettingRow', () => {
  it('names the control through the label and shows help', () => {
    render(
      <SettingRow label="Theme" help="Pick one" controlId="theme">
        <input id="theme" />
      </SettingRow>,
    );
    expect(screen.getByLabelText('Theme')).toBe(document.getElementById('theme'));
    expect(screen.getByText('Pick one')).toBeInTheDocument();
  });

  it('labels a group of controls when no control id is given', () => {
    render(
      <SettingRow label="Mode" help="Help text">
        <button type="button">A</button>
      </SettingRow>,
    );
    const group = screen.getByRole('group', { name: 'Mode' });
    expect(group).toContainElement(screen.getByRole('button', { name: 'A' }));
    expect(group).toHaveAccessibleDescription('Help text');
  });

  it('omits help when not given', () => {
    const { container } = render(
      <SettingRow label="X" controlId="x">
        <input id="x" />
      </SettingRow>,
    );
    expect(container.querySelector('.settings-view-row-help')).toBeNull();
  });
});
