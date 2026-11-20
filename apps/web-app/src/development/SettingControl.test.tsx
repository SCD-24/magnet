import { fireEvent, render, screen } from '@testing-library/react';
import { DEV_SETTINGS, type DevSettingValue } from '@magnet/api-contract/dev-settings';
import { SettingControl } from './SettingControl';

function setup(key: keyof typeof DEV_SETTINGS, value: DevSettingValue, source = 'default') {
  const onSet = jest.fn();
  const onClear = jest.fn();
  render(
    <SettingControl
      spec={DEV_SETTINGS[key]}
      value={value}
      source={source}
      onSet={onSet}
      onClear={onClear}
    />,
  );
  return { onSet, onClear };
}

describe('SettingControl by kind', () => {
  it('switch: a labelled checkbox that sets the new state', () => {
    const { onSet } = setup('require_gate', false);
    fireEvent.click(screen.getByRole('checkbox', { name: DEV_SETTINGS.require_gate.label }));
    expect(onSet).toHaveBeenCalledWith(true);
  });

  it('number: sends a value inside min and max on blur and refuses one outside', () => {
    const { onSet } = setup('verify_attempts', 3);
    const input = screen.getByRole('spinbutton', { name: DEV_SETTINGS.verify_attempts.label });
    expect(input).toHaveAttribute('min', '1');
    expect(input).toHaveAttribute('max', '10');
    fireEvent.change(input, { target: { value: '11' } });
    fireEvent.blur(input);
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a whole number from 1 to 10.');
    expect(onSet).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSet).toHaveBeenCalledWith(5);
  });

  it('number with a null default: "Use the default" clears, unticking sets the lowest value', () => {
    const { onSet } = setup('wave_width', null);
    const box = screen.getByRole('checkbox', { name: 'Use the default' });
    expect(box).toBeChecked();
    expect(screen.getByRole('spinbutton')).toBeDisabled();
    fireEvent.click(box);
    expect(onSet).toHaveBeenCalledWith(1);
  });

  it('number with a null default and a value: ticking "Use the default" clears the key', () => {
    const { onClear } = setup('wave_width', 4, 'user');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use the default' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('choice: one radio per choice', () => {
    const { onSet } = setup('review_mode', 'before_ship');
    expect(screen.getByRole('radio', { name: 'before_ship' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'per_wave' }));
    expect(onSet).toHaveBeenCalledWith('per_wave');
  });

  it('set: one checkbox per choice, sent in catalogue order', () => {
    const { onSet } = setup('gate_clauses_off', ['checks'], 'user');
    expect(screen.getByRole('checkbox', { name: 'checks' })).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'base' }));
    expect(onSet).toHaveBeenCalledWith(['checks', 'base']);
  });

  it('hosts: adds a valid host, removes one, and never sends one that fails validation', () => {
    const { onSet } = setup('registry_hosts', ['a.example.org'], 'user');
    const field = screen.getByRole('textbox', { name: 'Add a host' });
    fireEvent.change(field, { target: { value: 'https://b.example.org/x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a host name');
    fireEvent.change(field, { target: { value: 'a.example.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('alert')).toHaveTextContent('already in the list');
    expect(onSet).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: ' B.Example.org ' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onSet).toHaveBeenCalledWith(['a.example.org', 'b.example.org']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.example.org' }));
    expect(onSet).toHaveBeenLastCalledWith([]);
  });
});

describe('SettingControl facts', () => {
  it('shows the help text and the default, and no "changed" at the default', () => {
    setup('require_gate', false);
    expect(screen.getByText(DEV_SETTINGS.require_gate.help)).toBeInTheDocument();
    expect(screen.getByText('Default: Off')).toBeInTheDocument();
    expect(screen.queryByText('changed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Reset/ })).not.toBeInTheDocument();
  });

  it('shows "changed" and a Reset that clears when the source is not the default', () => {
    const { onClear } = setup('require_gate', true, 'user');
    expect(screen.getByText('changed')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Reset Require the gate before a pull request' }),
    );
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('says a guidance key is not checked, and says nothing for an enforced one', () => {
    setup('force_with_lease', false);
    expect(screen.getByText('The agent is told this. Magnet cannot check it.')).toBeInTheDocument();
  });

  it('has no guidance line for a key the store enforces', () => {
    setup('require_gate', false);
    expect(screen.queryByText(/Magnet cannot check it/)).not.toBeInTheDocument();
  });
});
