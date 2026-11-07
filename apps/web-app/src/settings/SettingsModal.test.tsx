import { fireEvent, render, screen } from '@testing-library/react';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import { baseAppApi, renderApp } from '../test/appHarness';

const SETTINGS_WIDTH_CLASS = 'settings-modal';

describe('Settings dialog width class', () => {
  it('gives the Settings dialog the settings-modal class from App', async () => {
    renderApp({
      api: baseAppApi({
        listAllRoutines: jest.fn().mockResolvedValue([]),
        getNotificationPrefs: jest.fn().mockResolvedValue({
          quietStartMin: null,
          quietEndMin: null,
          timezone: 'UTC',
          batchWindowSecs: 300,
        }),
      }),
    });
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for s$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    expect(dialog).toHaveClass('modal', SETTINGS_WIDTH_CLASS);
  });

  it('leaves other dialogs without the settings-modal class', () => {
    render(
      <ConfirmDialog
        title="Delete agent"
        message="Delete this agent?"
        confirmLabel="Delete"
        confirm={jest.fn().mockResolvedValue(undefined)}
        failedText="Could not delete."
        onUnauthorized={jest.fn()}
        onClose={jest.fn()}
        onDone={jest.fn()}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Delete agent' });
    expect(dialog).toHaveClass('modal', 'new-agent-modal');
    expect(dialog).not.toHaveClass(SETTINGS_WIDTH_CLASS);
  });
});
