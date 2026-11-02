import { act, fireEvent, render, screen } from '@testing-library/react';
import type { GetAgentToolsResponse, PutAgentToolsResponse } from '@magnet/api-contract';
import { ApiError } from '../api';
import { FirstPartyToolSwitch } from './FirstPartyToolSwitch';

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('first-party tool switch', () => {
  const WEB = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };
  const ROUTINES = { tool_id: 'routines', version: 1, actions: ['list'] };
  const entry = (g: typeof WEB) => ({ ...g, name: g.tool_id, description: '' });

  function setup(granted: boolean) {
    const getAgentTools = jest.fn<Promise<GetAgentToolsResponse>, [string]>(async () => ({
      version: 3,
      tools: granted ? [entry(WEB), entry(ROUTINES)] : [entry(WEB)],
    }));
    const putAgentTools = jest.fn<Promise<PutAgentToolsResponse>, unknown[]>(async () => ({
      agent: { id: 'a1', handle: 'a', status: 'active', version: 4 },
      changed: true,
      version: 4,
    }));
    render(
      <FirstPartyToolSwitch
        api={{ getAgentTools, putAgentTools }}
        agentId="a1"
        onUnauthorized={jest.fn()}
        toolId="routines"
        label="Manage routines"
        description="the thing"
      />,
    );
    return { getAgentTools, putAgentTools };
  }
  const toggle = () => screen.getByRole('switch', { name: 'Manage routines' });

  it('reflects the grant of the configured tool id', async () => {
    setup(true);
    await settle();
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
  });

  it('turning it on adds that tool; turning it off keeps the other grants', async () => {
    const off = setup(false);
    await settle();
    fireEvent.click(toggle());
    await settle();
    expect(off.putAgentTools).toHaveBeenCalledWith(
      'a1',
      [WEB, expect.objectContaining({ tool_id: 'routines' })],
      3,
      true,
    );
  });

  it('turning it off saves without the tool', async () => {
    const { putAgentTools } = setup(true);
    await settle();
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools).toHaveBeenCalledWith('a1', [WEB], 3, true);
  });

  it('saves against the latest version when the definition changed elsewhere', async () => {
    const { getAgentTools, putAgentTools } = setup(false);
    await settle();
    getAgentTools.mockResolvedValue({ version: 4, tools: [entry(WEB)] });
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools).toHaveBeenCalledWith(
      'a1',
      [WEB, expect.objectContaining({ tool_id: 'routines' })],
      4,
      true,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the description in the alert when saving fails', async () => {
    const { putAgentTools } = setup(false);
    putAgentTools.mockRejectedValueOnce(new ApiError(404, 'not_found'));
    await settle();
    fireEvent.click(toggle());
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not change the thing. Try again.');
    expect(toggle().tagName).toBe('BUTTON');
  });
});
