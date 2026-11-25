import { fireEvent, render, screen } from '@testing-library/react';
import { ComputerRootOption } from './ComputerRootOption';
import type { ComputerSettingsControl } from './useComputerSettings';

function control(rootEnabled = false) {
  const edit = jest.fn();
  const settings = {
    draft: { root_enabled: rootEnabled },
    saving: false,
    edit,
  } as unknown as ComputerSettingsControl;
  return { settings, edit };
}

const toggle = () => screen.getByRole('switch', { name: 'Allow root' });
const confirmButton = () => screen.getByRole('button', { name: 'Allow root' });

describe('ComputerRootOption', () => {
  it('is off by default and describes what it enables', () => {
    render(<ComputerRootOption settings={control().settings} />);
    expect(toggle()).not.toBeChecked();
    expect(toggle()).toHaveAccessibleDescription(
      'Lets this agent run commands as root, for example to install a downloaded .deb.',
    );
  });

  it('asks first and only sets the draft after confirming', async () => {
    const { settings, edit } = control();
    render(<ComputerRootOption settings={settings} />);
    fireEvent.click(toggle());
    expect(screen.getByText(/Only turn it on for an agent you trust\./)).toBeInTheDocument();
    expect(
      screen.getByText(/secrets you attached to only one agent are not sent for any agent there/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /After you turn root off, other agents' secrets that are set to only one agent stay off until you reset the computer\./,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /A reset does not erase home folders or \/shared, so files root left there remain\./,
      ),
    ).toBeInTheDocument();
    expect(edit).not.toHaveBeenCalled();
    fireEvent.click(confirmButton());
    await screen.findByRole('switch', { name: 'Allow root' });
    expect(edit).toHaveBeenCalledWith({ root_enabled: true });
    expect(screen.queryByText(/Only turn it on/)).not.toBeInTheDocument();
  });

  it('leaves it off when the dialog is cancelled', () => {
    const { settings, edit } = control();
    render(<ComputerRootOption settings={settings} />);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(edit).not.toHaveBeenCalled();
    expect(screen.queryByText(/Only turn it on/)).not.toBeInTheDocument();
  });

  it('turns off without asking', () => {
    const { settings, edit } = control(true);
    render(<ComputerRootOption settings={settings} />);
    expect(toggle()).toBeChecked();
    fireEvent.click(toggle());
    expect(edit).toHaveBeenCalledWith({ root_enabled: false });
    expect(screen.queryByText(/Only turn it on/)).not.toBeInTheDocument();
  });
});
