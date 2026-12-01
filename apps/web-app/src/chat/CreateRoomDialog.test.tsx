import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { CreateRoomDialog } from './CreateRoomDialog';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 1 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 1 };
const CRUX: Agent = { id: 'A3', handle: 'crux', status: 'active', version: 1 };
const noop = (): void => undefined;

function setup(defaultAgentId?: string) {
  const createRoom = jest.fn().mockReturnValue(new Promise(noop));
  const api = { createRoom } as unknown as Api;
  render(
    <CreateRoomDialog
      api={api}
      agents={[ATLAS, BOLT, CRUX]}
      defaultAgentId={defaultAgentId}
      onUnauthorized={noop}
      onClose={noop}
      onCreated={noop}
    />,
  );
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Sync' } });
  return createRoom;
}

const check = (handle: string): void => {
  fireEvent.click(screen.getByRole('checkbox', { name: `@${handle}` }));
};

const leadSelect = (): HTMLSelectElement => screen.getByRole('combobox', { name: 'Lead' });

describe('CreateRoomDialog lead', () => {
  it('requires a lead for 2+ agents and preselects the selected default agent', () => {
    const createRoom = setup(BOLT.id);
    check('atlas');
    check('bolt');
    expect(leadSelect().value).toBe(BOLT.id);
    expect(leadSelect().required).toBe(true);
    expect(screen.queryByRole('option', { name: 'No lead' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    expect(createRoom).toHaveBeenCalledWith({
      title: 'Sync',
      agent_ids: [ATLAS.id, BOLT.id],
      lead_agent_id: BOLT.id,
    });
  });

  it('else leads with the first agent added and moves the lead on when it is deselected', () => {
    const createRoom = setup(ATLAS.id);
    check('crux');
    check('bolt');
    expect(leadSelect().value).toBe(CRUX.id);
    check('atlas');
    expect(leadSelect().value).toBe(ATLAS.id);
    fireEvent.change(leadSelect(), { target: { value: BOLT.id } });
    check('bolt');
    expect(leadSelect().value).toBe(ATLAS.id);
    check('atlas');
    check('bolt');
    expect(leadSelect().value).toBe(CRUX.id);
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    expect(createRoom).toHaveBeenCalledWith(expect.objectContaining({ lead_agent_id: CRUX.id }));
  });
});

describe('CreateRoomDialog preset', () => {
  function open(preset?: { title: string; agentIds: string[] }) {
    const createRoom = jest.fn().mockReturnValue(new Promise(noop));
    render(
      <CreateRoomDialog
        api={{ createRoom } as unknown as Api}
        agents={[ATLAS, BOLT, CRUX]}
        defaultAgentId={ATLAS.id}
        preset={preset}
        onUnauthorized={noop}
        onClose={noop}
        onCreated={noop}
      />,
    );
    return createRoom;
  }

  it('starts with the preset title and members, and creates nothing until Create room', () => {
    const createRoom = open({ title: 'Team', agentIds: [ATLAS.id, BOLT.id] });
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Team');
    expect(screen.getByRole('checkbox', { name: '@atlas' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '@bolt' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '@crux' })).not.toBeChecked();
    expect(leadSelect().value).toBe(ATLAS.id);
    expect(createRoom).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Create room' }));
    expect(createRoom).toHaveBeenCalledWith({
      title: 'Team',
      agent_ids: [ATLAS.id, BOLT.id],
      lead_agent_id: ATLAS.id,
    });
  });

  it('selects the prefilled title on focus so typing replaces it', () => {
    open({ title: 'Team', agentIds: [ATLAS.id, BOLT.id] });
    const title = screen.getByLabelText('Title') as HTMLInputElement;
    fireEvent.focus(title);
    expect([title.selectionStart, title.selectionEnd]).toEqual([0, 4]);
  });

  it('selects the title only on the first focus, so a later focus keeps what the user typed', () => {
    open({ title: 'Team', agentIds: [ATLAS.id, BOLT.id] });
    const title = screen.getByLabelText('Title') as HTMLInputElement;
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: 'Teams' } });
    title.setSelectionRange(5, 5);
    fireEvent.blur(title);
    fireEvent.focus(title);
    expect([title.selectionStart, title.selectionEnd]).toEqual([5, 5]);
  });

  it('starts empty without a preset', () => {
    open();
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('button', { name: 'Create room' })).toBeDisabled();
  });
});

describe('CreateRoomDialog one agent', () => {
  const HINT = 'Rooms work best with two or more agents.';

  function openWith(agents: Agent[], onNewAgent?: () => void, onClose = noop) {
    render(
      <CreateRoomDialog
        api={{} as Api}
        agents={agents}
        onNewAgent={onNewAgent}
        onUnauthorized={noop}
        onClose={onClose}
        onCreated={noop}
      />,
    );
  }

  it('says rooms work best with two agents and New agent closes the dialog, then opens the form', () => {
    const calls: string[] = [];
    openWith(
      [ATLAS],
      () => calls.push('new'),
      () => calls.push('close'),
    );
    expect(screen.getByText(HINT)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(calls).toEqual(['close', 'new']);
  });

  it('keeps the hint but hides New agent when there is no way to make one', () => {
    openWith([ATLAS]);
    expect(screen.getByText(HINT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New agent' })).toBeNull();
  });

  it('does not count an archived agent', () => {
    openWith([ATLAS, { ...BOLT, status: 'archived' }], noop);
    expect(screen.getByText(HINT)).toBeInTheDocument();
  });

  it('shows no hint with 2 or more agents', () => {
    openWith([ATLAS, BOLT], noop);
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.queryByRole('button', { name: 'New agent' })).toBeNull();
  });
});

describe('CreateRoomDialog member limit', () => {
  const many: Agent[] = Array.from({ length: 9 }, (_, i) => ({
    id: 'M' + i,
    handle: 'agent' + i,
    status: 'active',
    version: 1,
  }));
  const open = (agents: Agent[], agentIds: string[]) =>
    render(
      <CreateRoomDialog
        api={{} as unknown as Api}
        agents={agents}
        preset={{ title: 'Team', agentIds }}
        onUnauthorized={noop}
        onClose={noop}
        onCreated={noop}
      />,
    );

  it('says why the rest are disabled once 8 are selected', () => {
    open(
      many,
      many.slice(0, 8).map((agent) => agent.id),
    );
    expect(
      screen.getByText('Choose 1 to 8 agents. 8 selected, the most a room holds.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '@agent8' })).toBeDisabled();
  });

  it('keeps the short line below 8 selected', () => {
    open(
      many,
      many.slice(0, 7).map((agent) => agent.id),
    );
    expect(screen.getByText('Choose 1 to 8 agents. 7 selected.')).toBeInTheDocument();
  });
});
