import { act, fireEvent, render, screen } from '@testing-library/react';
import { RoutinesToolSwitch } from './RoutinesToolSwitch';

describe('routines tool switch', () => {
  it('toggles the routines tool under its own label', async () => {
    const getAgentTools = jest.fn(async () => ({ version: 2, tools: [] }));
    const putAgentTools = jest.fn(async () => ({}));
    render(
      <RoutinesToolSwitch
        api={{ getAgentTools, putAgentTools } as never}
        agentId="a1"
        onUnauthorized={jest.fn()}
      />,
    );
    const toggle = await screen.findByRole('switch', {
      name: 'Let this agent manage its routines from chat',
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(putAgentTools).toHaveBeenCalledWith(
      'a1',
      [expect.objectContaining({ tool_id: 'routines' })],
      2,
      true,
    );
  });
});
