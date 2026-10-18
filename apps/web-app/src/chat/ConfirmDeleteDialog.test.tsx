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

const button = (): HTMLButtonElement =>
  screen.getByRole('button', { name: 'Delete room' }) as HTMLButtonElement;
const input = (): HTMLElement => screen.getByLabelText(/Type/);

describe('ConfirmDeleteDialog', () => {
  it('keeps Delete disabled until the exact name is typed', () => {
    const props = setup();
    expect(button().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: 'old retro' } });
    expect(button().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    expect(button().disabled).toBe(false);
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

  it('signs out on 401', async () => {
    const remove = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const props = setup({ remove });
    fireEvent.change(input(), { target: { value: 'Old retro' } });
    fireEvent.click(button());
    await waitFor(() => expect(props.onUnauthorized).toHaveBeenCalled());
  });
});
