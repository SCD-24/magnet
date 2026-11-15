import { VM_FACTS } from '@magnet/api-contract';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../App';
import { ApiError } from '../api';
import { makeApi } from '../test/appApi-harness';
import { makeAuth } from '../test/appHarness';
import { SystemPage } from './SystemPage';
import type { GuidanceItem, SystemApi } from './systemApi';

const SECTION: GuidanceItem = {
  key: 'batching',
  title: 'Batching tool calls',
  description: 'Which tool calls the agent may group.',
  text: 'Default batching text',
  defaultText: 'Default batching text',
  customized: false,
};
const OTHER: GuidanceItem = { ...SECTION, key: 'routines', title: 'Scheduled work' };

function makeSystem(sections: GuidanceItem[] = [SECTION, OTHER]) {
  return {
    listGuidance: jest.fn().mockResolvedValue(sections),
    saveGuidance: jest.fn(),
    resetGuidance: jest.fn().mockResolvedValue(undefined),
  } satisfies Record<keyof SystemApi, jest.Mock>;
}

async function renderPage(system = makeSystem()) {
  const onUnauthorized = jest.fn();
  render(<SystemPage api={system} onUnauthorized={onUnauthorized} />);
  const card = await screen.findByRole('region', { name: 'Batching tool calls' });
  return { system, onUnauthorized, card };
}

describe('SystemPage', () => {
  it('shows the intro, a collapsed row per section and the closed read-only facts', async () => {
    const { card } = await renderPage();
    expect(screen.getByRole('heading', { name: 'Agent guidance', level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/The guidance every agent gets/)).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(2);
    expect(within(card).getByText('Default batching text')).toBeInTheDocument();
    expect(within(card).getByText('Default')).toBeInTheDocument();
    expect(within(card).queryByRole('textbox')).toBeNull();
    const summary = screen.getByText('What agents know about their computer (read-only)');
    const facts = summary.closest('details') as HTMLDetailsElement;
    expect(facts.open).toBe(false);
    expect(within(facts).getByText(VM_FACTS[0])).toBeInTheDocument();
  });

  it('shows the Customized badge for a customized section', async () => {
    await renderPage(makeSystem([{ ...SECTION, text: 'mine', customized: true }]));
    expect(screen.getByText('Customized')).toBeInTheDocument();
    expect(screen.queryByText('Default')).toBeNull();
  });

  it('edits and saves, shows the new text and returns focus to Edit', async () => {
    const { system, card } = await renderPage();
    system.saveGuidance.mockResolvedValue({ ...SECTION, text: 'mine', customized: true });
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const box = within(card).getByRole('textbox', { name: 'Batching tool calls' });
    expect(within(card).getByText('21 / 4000')).toBeInTheDocument();
    fireEvent.change(box, { target: { value: 'mine' } });
    expect(within(card).getByText('4 / 4000')).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: 'Save' }));
    expect(await within(card).findByText('Saved.')).toHaveAttribute('role', 'status');
    expect(within(card).queryByRole('textbox')).toBeNull();
    expect(within(card).getByText('mine')).toBeInTheDocument();
    expect(system.saveGuidance).toHaveBeenCalledWith('batching', 'mine');
    expect(within(card).getByText('Customized')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Edit' })).toHaveFocus();
  });

  it('cancels without saving and returns focus to Edit', async () => {
    const { system, card } = await renderPage();
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(card).getByRole('textbox'), { target: { value: 'x' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Cancel' }));
    expect(system.saveGuidance).not.toHaveBeenCalled();
    expect(within(card).getByText('Default batching text')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Edit' })).toHaveFocus();
  });

  it('disables Save when the text is empty or over the limit', async () => {
    const { card } = await renderPage();
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const box = within(card).getByRole('textbox');
    fireEvent.change(box, { target: { value: '' } });
    expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(box, { target: { value: 'a'.repeat(4001) } });
    expect(within(card).getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('keeps the editor open and shows an error when saving fails', async () => {
    const { system, card } = await renderPage();
    system.saveGuidance.mockRejectedValue(new ApiError(413, 'too_large'));
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Save' }));
    expect(await within(card).findByRole('alert')).toHaveTextContent(/Could not save/);
    expect(within(card).getByRole('textbox')).toBeInTheDocument();
  });

  it('resets to default after an inline confirm', async () => {
    const custom = { ...SECTION, text: 'mine', customized: true };
    const { system, card } = await renderPage(makeSystem([custom]));
    fireEvent.click(within(card).getByRole('button', { name: 'Reset to default' }));
    expect(system.resetGuidance).not.toHaveBeenCalled();
    expect(within(card).getByRole('button', { name: 'Confirm reset' })).toHaveFocus();
    fireEvent.click(within(card).getByRole('button', { name: 'Confirm reset' }));
    expect(await within(card).findByText('Default batching text')).toBeInTheDocument();
    expect(system.resetGuidance).toHaveBeenCalledWith('batching');
    expect(within(card).queryByText('Customized')).toBeNull();
    expect(within(card).getByText('Default')).toBeInTheDocument();
    expect(within(card).getByRole('status')).toHaveTextContent('Reset to default');
  });

  it('backs out of a reset confirm', async () => {
    const { system, card } = await renderPage(
      makeSystem([{ ...SECTION, text: 'mine', customized: true }]),
    );
    fireEvent.click(within(card).getByRole('button', { name: 'Reset to default' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Keep my text' }));
    expect(system.resetGuidance).not.toHaveBeenCalled();
    expect(within(card).getByRole('button', { name: 'Reset to default' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Edit' })).toHaveFocus();
  });

  it('shows an error with retry when loading fails', async () => {
    const system = makeSystem();
    system.listGuidance.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    render(<SystemPage api={system} onUnauthorized={jest.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load/);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'Batching tool calls' })).toBeInTheDocument();
  });

  it('signs out through onUnauthorized when the session expired', async () => {
    const system = makeSystem();
    system.listGuidance.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const onUnauthorized = jest.fn();
    render(<SystemPage api={system} onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });

  it('opens from the Settings page link and goes back to the chat', async () => {
    const api = makeApi([{ id: 'A1', handle: 'atlas', status: 'active' }]);
    render(
      <App
        auth={makeAuth()}
        api={api as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        system={makeSystem()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for sam$/ }));
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(items).toEqual(['Settings', 'Sign out']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    fireEvent.click(
      within(await screen.findByRole('navigation', { name: 'Settings' })).getByRole('link', {
        name: 'Agent guidance',
      }),
    );
    expect(
      await screen.findByRole('heading', { name: 'Agent guidance', level: 1 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/settings/agent-guidance');
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    expect(screen.queryByRole('heading', { name: 'Agent guidance', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
  });
});
