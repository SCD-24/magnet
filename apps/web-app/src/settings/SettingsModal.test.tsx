import { render, screen } from '@testing-library/react';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';

const SETTINGS_WIDTH_CLASS = 'settings-modal';

describe('Settings dialog width class', () => {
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
