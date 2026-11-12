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
