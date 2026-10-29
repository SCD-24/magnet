import { act, fireEvent, render, screen } from '@testing-library/react';
import type { GetAgentToolsResponse, PutAgentToolsResponse } from '@magnet/api-contract';
import { ApiError } from '../api';
import { ComputerToolSwitch } from './ComputerToolSwitch';

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('computer tool switch', () => {
  const WEB = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };
  const COMPUTER = { tool_id: 'computer', version: 1, actions: ['click', 'type'] };
  const entry = (g: typeof WEB) => ({ ...g, name: g.tool_id, description: '' });

  function toolsSetup(granted: boolean) {
    const getAgentTools = jest.fn<Promise<GetAgentToolsResponse>, [string]>(async () => ({
      version: 3,
      tools: granted ? [entry(WEB), entry(COMPUTER)] : [entry(WEB)],
    }));
    const putAgentTools = jest.fn<Promise<PutAgentToolsResponse>, unknown[]>(async () => ({
      agent: { id: 'a1', handle: 'a', status: 'active', version: 4 },
      changed: true,
      version: 4,
    }));
    render(
      <ComputerToolSwitch
        api={{ getAgentTools, putAgentTools }}
        agentId="a1"
        onUnauthorized={jest.fn()}
      />,
    );
    return { getAgentTools, putAgentTools };
  }
  const toggle = () => screen.getByRole('switch', { name: 'Let this agent use its computer' });

  it('is on when the definition grants computer', async () => {
    toolsSetup(true);
    await settle();
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
  });

  it('is off when it does not, and turning it on saves a new version with computer added', async () => {
    const { getAgentTools, putAgentTools } = toolsSetup(false);
    await settle();
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle());
    expect(toggle()).toBeDisabled();
    await settle();
    expect(putAgentTools).toHaveBeenCalledTimes(1);
    const [agentId, tools, version, acknowledge] = putAgentTools.mock.calls[0] as [
      string,
      { tool_id: string }[],
      number,
      boolean,
    ];
    expect(agentId).toBe('a1');
    expect(version).toBe(3);
    expect(acknowledge).toBe(true);
    expect(tools).toEqual([WEB, expect.objectContaining({ tool_id: 'computer', version: 1 })]);
    expect(getAgentTools).toHaveBeenCalledTimes(2);
    expect(toggle()).toBeEnabled();
  });

  it('turning it off saves a new version without computer and keeps the other grants', async () => {
    const { putAgentTools } = toolsSetup(true);
    await settle();
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools).toHaveBeenCalledWith('a1', [WEB], 3, true);
  });

  it.each([
    ['not_found', new ApiError(404, 'not_found')],
    ['eval_required', new ApiError(422, 'validation', 'eval_required', { code: 'eval_required' })],
  ])('shows an alert and keeps the old state when saving fails (%s)', async (_name, failure) => {
    const { putAgentTools } = toolsSetup(false);
    putAgentTools.mockRejectedValueOnce(failure);
    await settle();
    fireEvent.click(toggle());
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not change the computer setting');
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    expect(toggle()).toBeEnabled();
  });

  it('on a version conflict reloads, says the agent changed, and retries with the fresh version', async () => {
    const { getAgentTools, putAgentTools } = toolsSetup(false);
    putAgentTools.mockRejectedValueOnce(new ApiError(409, 'conflict', 'version_conflict'));
    getAgentTools.mockResolvedValueOnce({ version: 5, tools: [entry(WEB)] });
    await settle();
    fireEvent.click(toggle());
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('changed elsewhere');
    expect(getAgentTools).toHaveBeenCalledTimes(2);
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools.mock.calls[1]?.[2]).toBe(5);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is a focusable native button, so Space and Enter operate it', async () => {
    toolsSetup(false);
    await settle();
    expect(toggle().tagName).toBe('BUTTON');
    toggle().focus();
    expect(toggle()).toHaveFocus();
  });
});
