import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import { ConfirmDeleteDialog, type ConfirmDeleteDialogProps } from './ConfirmDeleteDialog';

function setup(overrides: Partial<ConfirmDeleteDialogProps> = {}) {
  const props: ConfirmDeleteDialogProps = {
    title: 'Delete room',
    name: 'Old retro',
    description: 'Gone forever.',
    confirmLabel: 'Delete room',
    remove: jest.fn().mockResolvedValue(undefined),
    onUnauthorized: jest.fn(),
    onClose: jest.fn(),
    onDeleted: jest.fn(),
    ...overrides,
  };
  render(<ConfirmDeleteDialog {...props} />);
  return props;
}

function setClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
});

const button = (): HTMLButtonElement =>
  screen.getByRole('button', { name: 'Delete room' }) as HTMLButtonElement;
const input = (): HTMLElement => screen.getByLabelText(/Type/);

describe('ConfirmDeleteDialog', () => {
  it('keeps Delete disabled until the exact name is typed', () => {
    const props = setup();
    expect(button().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: 'old retro' } });
    expect(button().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: 'Old retro ' } });
    expect(button().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: ' Old retro' } });
    expect(button().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    expect(button().disabled).toBe(false);
    expect(props.remove).not.toHaveBeenCalled();
  });

  it('closes on Escape and on Cancel without calling the API', () => {
    const props = setup();
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClose).toHaveBeenCalledTimes(2);
    expect(props.remove).not.toHaveBeenCalled();
    expect(props.onDeleted).not.toHaveBeenCalled();
  });

  it('sends a single request when Delete is clicked twice', async () => {
    let finish: () => void = () => undefined;
    const remove = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const props = setup({ remove });
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    const submit = button();
    fireEvent.click(submit);
    fireEvent.click(submit);
    fireEvent.submit(submit.closest('form') as HTMLFormElement);
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    finish();
    await waitFor(() => expect(props.onDeleted).toHaveBeenCalledTimes(1));
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('keeps focus inside the dialog and gives it back to the opener on close', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const view = render(
      <ConfirmDeleteDialog
        title="Delete room"
        name="Old retro"
        description="Gone forever."
        confirmLabel="Delete room"
        remove={jest.fn()}
        onUnauthorized={jest.fn()}
        onClose={jest.fn()}
        onDeleted={jest.fn()}
      />,
    );
    expect(input()).toHaveFocus();
    const close = screen.getByRole('button', { name: 'Close' });
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    button().focus();
    fireEvent.keyDown(button(), { key: 'Tab' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(button()).toHaveFocus();
    view.unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it('copies the name on click, announces it and focuses the input', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Old retro' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
    expect(writeText).toHaveBeenCalledWith('Old retro');
    expect(input()).toHaveFocus();
    expect(input()).toHaveAccessibleName('Type Old retro to confirm');
  });

  it('says so when the copy fails and does not delete', async () => {
    setClipboard(jest.fn().mockRejectedValue(new Error('denied')));
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Old retro' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy"));
    expect(props.remove).not.toHaveBeenCalled();
  });

  it('deletes and reports success', async () => {
    const props = setup();
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    fireEvent.click(button());
    await waitFor(() => expect(props.onDeleted).toHaveBeenCalled());
    expect(props.remove).toHaveBeenCalledTimes(1);
  });

  it('shows a failure and stays open', async () => {
    const remove = jest.fn().mockRejectedValue(new ApiError(409, 'conflict', 'not_archived'));
    const props = setup({ remove });
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    fireEvent.click(button());
    await waitFor(() => expect(screen.getByRole('alert').textContent).not.toBe(''));
    expect(props.onDeleted).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
  });

  it.each([
    ['403', new ApiError(403, 'unknown')],
    ['a network failure', new TypeError('Failed to fetch')],
  ])('shows %s inside the dialog and stays open', async (_name, failure) => {
    const props = setup({ remove: jest.fn().mockRejectedValue(failure) });
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    fireEvent.click(button());
    await waitFor(() => expect(screen.getByRole('alert').textContent).not.toBe(''));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(props.onDeleted).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
  });

  it("prefers the caller's text for a failure it knows", async () => {
    const remove = jest.fn().mockRejectedValue(new ApiError(409, 'conflict', 'not_archived'));
    setup({ remove, describeError: () => 'No longer archived.' });
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    fireEvent.click(button());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('No longer archived.'));
  });

  it('signs out on 401', async () => {
    const remove = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const props = setup({ remove });
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    fireEvent.click(button());
    await waitFor(() => expect(props.onUnauthorized).toHaveBeenCalled());
  });
});
