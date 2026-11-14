import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../api';
import type { ComputerApi, PendingWake } from '../computerApi';
import { PendingWakes } from './PendingWakes';

const DEADLINE = Date.UTC(2026, 0, 1, 15, 40) / 1000;
const deadlineLabel = new Date(DEADLINE * 1000).toLocaleTimeString(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

const PROGRAM: PendingWake = {
  id: 'w1',
  agent_id: 'a1',
  kind: 'program',
  program_name: 'make',
  note: '<b>check the build</b>',
  deadline_at: DEADLINE,
  created_at: DEADLINE - 60,
};
const TIMER: PendingWake = { ...PROGRAM, id: 'w2', kind: 'timer', program_name: '', note: '' };

function setup(first: PendingWake[]) {
  let next = first;
  const listWakes = jest.fn(async () => next);
  const cancelWake = jest.fn(async () => undefined);
  const api = { listWakes, cancelWake } as unknown as ComputerApi;
  const props = { api, agentId: 'a1', onUnauthorized: jest.fn() };
  const view = render(<PendingWakes {...props} refreshKey={false} />);
  return {
    listWakes,
    cancelWake,
    props,
    serve: (value: PendingWake[]) => {
      next = value;
    },
    rerender: (key: boolean) => view.rerender(<PendingWakes {...props} refreshKey={key} />),
  };
}

it('renders a program wake and a timer wake, the note as plain text', async () => {
  setup([PROGRAM, TIMER]);
  expect(
    await screen.findByText(`Waiting until make exits or ${deadlineLabel}`, { exact: false }),
  ).toBeInTheDocument();
  expect(screen.getByText(`Waiting until ${deadlineLabel}`)).toBeInTheDocument();
  expect(screen.getByText('<b>check the build</b>', { exact: false })).toBeInTheDocument();
  expect(document.querySelector('b')).toBeNull();
});

it('renders nothing without pending wakes', async () => {
  const { listWakes } = setup([]);
  await act(async () => undefined);
  expect(listWakes).toHaveBeenCalledWith('a1');
  expect(screen.queryByRole('button')).toBeNull();
});

it('cancels through the API from a named, focusable button, then reads again', async () => {
  const { cancelWake, listWakes, serve } = setup([TIMER]);
  const button = await screen.findByRole('button', { name: `Cancel wait until ${deadlineLabel}` });
  button.focus();
  expect(button).toHaveFocus();
  serve([]);
  fireEvent.click(button);
  await act(async () => undefined);
  expect(cancelWake).toHaveBeenCalledWith('w2');
  expect(listWakes).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button')).toBeNull();
});

it('shows a short inline error when the cancel fails', async () => {
  const { cancelWake } = setup([TIMER]);
  cancelWake.mockRejectedValueOnce(new ApiError(503, 'unknown'));
  fireEvent.click(await screen.findByRole('button', { name: /Cancel wait/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not cancel. Try again.');
});

it('reads again when the refresh key changes (a task started or ended)', async () => {
  const { listWakes, rerender, serve } = setup([TIMER]);
  await screen.findByRole('button');
  serve([]);
  rerender(true);
  await act(async () => undefined);
  expect(listWakes).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button')).toBeNull();
});

it('signs out on a 401', async () => {
  const { listWakes, props } = setup([]);
  await act(async () => undefined);
  listWakes.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
  render(<PendingWakes {...props} refreshKey />);
  await act(async () => undefined);
  expect(props.onUnauthorized).toHaveBeenCalled();
});
