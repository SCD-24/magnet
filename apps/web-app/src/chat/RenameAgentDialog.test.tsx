import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { RenameAgentDialog, type RenameAgentDialogProps } from './RenameAgentDialog';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const RENAMED: Agent = { ...AGENT, handle: 'atlas2', version: 4 };

function setup(renameAgentHandle: jest.Mock) {
  const props: RenameAgentDialogProps = {
    agent: AGENT,
    api: { renameAgentHandle },
    onUnauthorized: jest.fn(),
    onClose: jest.fn(),
    onRenamed: jest.fn(),
  };
  render(<RenameAgentDialog {...props} />);
  return props;
}

const input = (): HTMLInputElement => screen.getByLabelText('Handle') as HTMLInputElement;
const type = (value: string): void => {
  fireEvent.change(input(), { target: { value } });
};
const save = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
};

describe('RenameAgentDialog', () => {
  it('opens on a labelled input holding the current handle, selected, with the 30 day note', () => {
    setup(jest.fn());
    expect(input()).toHaveFocus();
    expect(input().value).toBe('atlas');
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 'atlas'.length]);
    expect(screen.getByText(/old @atlas keeps working for 30 days/i)).toBeInTheDocument();
    expect(screen.getByText(/not rewritten/i)).toBeInTheDocument();
  });

  it('saves the handle without a leading @ and reports the renamed agent', async () => {
    const renameAgentHandle = jest.fn().mockResolvedValue(RENAMED);
    const props = setup(renameAgentHandle);
    type('  @atlas2 ');
    save();
    await waitFor(() => expect(props.onRenamed).toHaveBeenCalledWith(RENAMED));
    expect(renameAgentHandle).toHaveBeenCalledWith('A1', 'atlas2');
  });

  it('sends one request for a double submit', async () => {
    const renameAgentHandle = jest.fn().mockResolvedValue(RENAMED);
    const props = setup(renameAgentHandle);
    type('atlas2');
    const button = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(props.onRenamed).toHaveBeenCalledTimes(1));
    expect(renameAgentHandle).toHaveBeenCalledTimes(1);
  });

  it('shows an inline alert for an invalid handle and sends nothing', () => {
    const renameAgentHandle = jest.fn();
    setup(renameAgentHandle);
    type('A!');
    save();
    expect(screen.getByRole('alert')).toHaveTextContent('Use 3-32 characters.');
    expect(input()).toHaveAttribute('aria-invalid', 'true');
    expect(renameAgentHandle).not.toHaveBeenCalled();
  });

  it('just closes when the handle is unchanged', () => {
    const renameAgentHandle = jest.fn();
    const props = setup(renameAgentHandle);
    type('@atlas');
    save();
    expect(props.onClose).toHaveBeenCalled();
    expect(renameAgentHandle).not.toHaveBeenCalled();
  });

  it('says a taken handle is taken and keeps the typed text', async () => {
    setup(jest.fn().mockRejectedValue(new ApiError(409, 'conflict', 'handle_taken')));
    type('bolt');
    save();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('@bolt is taken'));
    expect(input().value).toBe('bolt');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('says an archived agent cannot be renamed on 409 not_active', async () => {
    setup(jest.fn().mockRejectedValue(new ApiError(409, 'conflict', 'not_active')));
    type('bolt');
    save();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/archived/i));
  });

  it('shows a failure and lets the user save again', async () => {
    const renameAgentHandle = jest
      .fn()
      .mockRejectedValueOnce(new ApiError(500, 'unknown'))
      .mockResolvedValue(RENAMED);
    const props = setup(renameAgentHandle);
    type('atlas2');
    save();
    await waitFor(() => expect(screen.getByRole('alert')).not.toBeEmptyDOMElement());
    save();
    await waitFor(() => expect(props.onRenamed).toHaveBeenCalledWith(RENAMED));
  });

  it('signs out on 401 without an inline error', async () => {
    const props = setup(jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized')));
    type('atlas2');
    save();
    await waitFor(() => expect(props.onUnauthorized).toHaveBeenCalled());
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
  });

  it('closes on Escape and Cancel', () => {
    const props = setup(jest.fn());
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });
});
