import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };

async function renderChat() {
  const api = {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  };
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS]}
        api={api as unknown as Api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        onAgentChanged={jest.fn()}
      />,
    );
  });
}

const header = () => document.querySelector('.chat-header') as HTMLElement;
const drag = (types: string[]) => ({ dataTransfer: { types, files: [], dropEffect: 'copy' } });

describe('a file dropped where the chat takes none', () => {
  beforeEach(renderChat);

  it('is cancelled over the header, so the browser does not open it, and shows not-allowed', () => {
    const over = drag(['Files']);
    expect(fireEvent.dragOver(header(), over)).toBe(false);
    expect(over.dataTransfer.dropEffect).toBe('none');
    expect(fireEvent.drop(header(), drag(['Files']))).toBe(false);
  });

  it('is cancelled over the rail too', () => {
    const rail = screen.getAllByRole('navigation')[0]!;
    expect(fireEvent.dragOver(rail, drag(['Files']))).toBe(false);
    expect(fireEvent.drop(rail, drag(['Files']))).toBe(false);
  });

  it('leaves a text or link drag alone', () => {
    const over = drag(['text/plain']);
    expect(fireEvent.dragOver(header(), over)).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe('copy');
    expect(fireEvent.drop(header(), drag(['text/uri-list']))).toBe(true);
  });
});
