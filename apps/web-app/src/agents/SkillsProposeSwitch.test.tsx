import { act, fireEvent, render, screen } from '@testing-library/react';
import type { GetAgentToolsResponse, PutAgentToolsResponse } from '@magnet/api-contract';
import { ApiError } from '../api';
import { SkillsProposeSwitch } from './SkillsProposeSwitch';

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const WEB = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };
const READ = { tool_id: 'skills', version: 1, actions: ['read'] };
const BOTH = { tool_id: 'skills', version: 1, actions: ['read', 'propose'] };
const entry = (g: typeof WEB) => ({ ...g, name: g.tool_id, description: '' });

function setup(tools: (typeof WEB)[]) {
  const getAgentTools = jest.fn<Promise<GetAgentToolsResponse>, [string]>(async () => ({
    version: 3,
    tools: tools.map(entry),
  }));
  const putAgentTools = jest.fn<Promise<PutAgentToolsResponse>, unknown[]>(async () => ({
    agent: { id: 'a1', handle: 'a', status: 'active', version: 4 },
    changed: true,
    version: 4,
  }));
  const onUnauthorized = jest.fn();
  render(
    <SkillsProposeSwitch
      api={{ getAgentTools, putAgentTools }}
      agentId="a1"
      onUnauthorized={onUnauthorized}
    />,
  );
  return { getAgentTools, putAgentTools, onUnauthorized };
}
const toggle = () => screen.getByRole('switch', { name: 'This agent may propose skills' });

describe('SkillsProposeSwitch', () => {
  it('shows nothing while loading, then the switch state and the hint', async () => {
    setup([WEB, BOTH]);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    await settle();
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    expect(
      screen.getByText('It files proposals for you to review; it never saves a skill by itself.'),
    ).toBeVisible();
  });

  it('turning it on saves propose on the skills grant with the loaded version', async () => {
    const { putAgentTools } = setup([WEB, READ]);
    await settle();
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools).toHaveBeenCalledWith('a1', [WEB, BOTH], 3, true);
  });

  it('turning it off keeps read on the skills grant', async () => {
    const { putAgentTools } = setup([WEB, BOTH]);
    await settle();
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools).toHaveBeenCalledWith('a1', [WEB, READ], 3, true);
  });

  it('on a 409 reads the latest tools and saves once more', async () => {
    const { getAgentTools, putAgentTools } = setup([WEB]);
    await settle();
    putAgentTools.mockRejectedValueOnce(new ApiError(409, 'unknown'));
    getAgentTools.mockResolvedValueOnce({ version: 3, tools: [entry(WEB)] });
    getAgentTools.mockResolvedValueOnce({ version: 5, tools: [entry(WEB), entry(READ)] });
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools).toHaveBeenCalledTimes(2);
    expect(putAgentTools).toHaveBeenLastCalledWith('a1', [WEB, BOTH], 5, true);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows an error when saving fails, and when the retry conflicts again', async () => {
    const { putAgentTools } = setup([WEB]);
    await settle();
    putAgentTools.mockRejectedValue(new ApiError(409, 'unknown'));
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not change whether this agent may propose skills. Try again.',
    );
    expect(toggle()).not.toBeDisabled();
  });

  it('says the agent would have too many tool actions, without a retry', async () => {
    const { putAgentTools } = setup([WEB]);
    await settle();
    putAgentTools.mockRejectedValueOnce(
      new ApiError(400, 'validation', 'too_many_actions', { message: 'server text' }),
    );
    fireEvent.click(toggle());
    await settle();
    expect(putAgentTools).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).toBe(
      'This would give the agent more than 120 tool actions. Turn off tools it does not need or remove a setup first.',
    );
  });

  it('reports an ended session', async () => {
    const { putAgentTools, onUnauthorized } = setup([WEB]);
    await settle();
    putAgentTools.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    fireEvent.click(toggle());
    await settle();
    expect(onUnauthorized).toHaveBeenCalled();
  });
});
