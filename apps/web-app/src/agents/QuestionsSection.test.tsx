import { act, fireEvent, render, screen } from '@testing-library/react';
import { QuestionsSection } from './QuestionsSection';

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

const WEB = {
  tool_id: 'web_fetch',
  version: 1,
  actions: ['fetch'],
  name: 'web_fetch',
  description: '',
};

function setup(tools = [WEB]) {
  const getAgentTools = jest.fn(async () => ({ version: 2, tools }));
  const putAgentTools = jest.fn(async () => ({
    agent: { id: 'a1', handle: 'a', status: 'active', version: 3 },
    changed: true,
    version: 3,
  }));
  render(
    <QuestionsSection
      api={{ getAgentTools, putAgentTools }}
      agentId="a1"
      onUnauthorized={jest.fn()}
    />,
  );
  return { getAgentTools, putAgentTools };
}

describe('questions section', () => {
  it('names the section and says where questions show, before the switch loads', async () => {
    setup();
    expect(screen.getByRole('region', { name: 'Questions' })).toBeInTheDocument();
    expect(
      screen.getByText(/In Slack, Teams, email and text the agent asks in its reply/),
    ).toBeVisible();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    await settle();
  });

  it('shows the switch off for an agent without ask_user, and turning it on saves ask_user', async () => {
    const { putAgentTools } = setup();
    await settle();
    const toggle = screen.getByRole('switch', { name: 'Let this agent ask me questions' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    await settle();
    expect(putAgentTools).toHaveBeenCalledWith(
      'a1',
      [
        { tool_id: 'web_fetch', version: 1, actions: ['fetch'] },
        { tool_id: 'ask_user', version: 1, actions: ['ask'] },
      ],
      2,
      true,
    );
  });

  it('shows the switch on for an agent that has ask_user', async () => {
    setup([
      WEB,
      { tool_id: 'ask_user', version: 1, actions: ['ask'], name: 'ask_user', description: '' },
    ]);
    await settle();
    expect(screen.getByRole('switch', { name: 'Let this agent ask me questions' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });
});
