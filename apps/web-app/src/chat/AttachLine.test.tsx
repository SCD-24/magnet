import type { ReactNode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { EMPTY_CHAT_ATTACH, EMPTY_ROOM_ATTACH } from './AttachLine';
import { ChatDropScope } from './ChatDropScope';
import { Composer } from './Composer';
import { createRegistry } from './commands/registry';
import {
  onUnauthorized,
  png,
  resetAttachmentMocks,
  settle,
  trayNames,
  uploadMock,
} from './composerAttachments-harness';
import { EmptyChat } from './EmptyChat';
import { EmptyRoom } from './EmptyRoom';
import { SharedImageProvider } from './sharedImageContext';

const REFUSAL = "Can't add files while /fork is running. Add them once the new chat opens.";
const access = {
  api: {
    uploadChatAttachment: uploadMock,
    deleteSharedFile: jest.fn(),
  } as unknown as SharedFilesApi,
  openFiles: jest.fn(),
};
const agent = (id: string) => ({ id, handle: id, status: 'active' }) as Agent;
const [atlas, bea, cy] = [agent('atlas'), agent('bea'), agent('cy')];

function chat(empty: ReactNode, opts: { files?: boolean; leaving?: string } = {}) {
  const { files = true, leaving } = opts;
  const commands = leaving
    ? { surface: 'chat' as const, registry: createRegistry([]), execute: jest.fn(), leaving }
    : undefined;
  return render(
    <SharedImageProvider value={access}>
      <ChatDropScope aria-label="Chat">
        {empty}
        <Composer
          busy={false}
          onSend={jest.fn()}
          attachments={files ? { threadId: 'T1', onUnauthorized } : undefined}
          commands={commands}
        />
      </ChatDropScope>
    </SharedImageProvider>,
  );
}

const chatEmpty = (greeting = false) => (
  <EmptyChat agent={atlas} onPick={jest.fn()} greeting={greeting} />
);
const roomEmpty = (over: Partial<Parameters<typeof EmptyRoom>[0]> = {}) => (
  <EmptyRoom
    roomTitle="Ops"
    archived={false}
    leadAgentId="atlas"
    members={[atlas, bea]}
    agents={[atlas, bea]}
    onPick={jest.fn()}
    onAdd={jest.fn(() => Promise.resolve([]))}
    {...over}
  />
);
const button = () => screen.getByRole('button', { name: 'Attach file' });

describe('the attach line in an empty chat or room', () => {
  beforeEach(resetAttachmentMocks);
  afterEach(() => jest.restoreAllMocks());

  it.each([false, true])(
    'shows the sentence and one button in an empty chat (greeting %s)',
    (g) => {
      chat(chatEmpty(g));
      expect(screen.getByText(EMPTY_CHAT_ATTACH)).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Attach file' })).toHaveLength(1);
    },
  );

  it('shows the room sentence and one button in an empty room', () => {
    chat(roomEmpty());
    expect(screen.getByText(EMPTY_ROOM_ATTACH)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Attach file' })).toHaveLength(1);
  });

  it('puts the line after the add-teammate block in a small room', () => {
    chat(roomEmpty({ members: [atlas], agents: [atlas, bea, cy] }));
    const add = screen.getByText('Rooms work best with two or more agents.');
    const line = screen.getByText(EMPTY_ROOM_ATTACH);
    expect(add.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('opens the file picker of its composer on click', () => {
    const click = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    chat(chatEmpty());
    fireEvent.click(button());
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.contexts[0]).toBe(screen.getByTestId('composer-file-input'));
  });

  it('moves focus to the message box once files are chosen', async () => {
    jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    chat(chatEmpty());
    fireEvent.click(button());
    fireEvent.change(screen.getByTestId('composer-file-input'), {
      target: { files: [png('contract.png')] },
    });
    await settle();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
    expect(trayNames()).toEqual(['contract.png']);
  });

  it('refuses with the usual line and opens no dialog while a command leaves the chat', () => {
    const click = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    chat(chatEmpty(), { leaving: 'fork' });
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button());
    expect(click).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
  });

  it('shows nothing when the composer takes no files', () => {
    chat(chatEmpty(), { files: false });
    expect(screen.queryByText(EMPTY_CHAT_ATTACH)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Attach file' })).toBeNull();
  });

  it('shows nothing outside a chat', () => {
    render(chatEmpty());
    expect(screen.queryByText(EMPTY_CHAT_ATTACH)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Attach file' })).toBeNull();
  });

  it('shows nothing in a room with no active member', () => {
    chat(roomEmpty({ members: [], agents: [atlas, bea] }));
    expect(screen.queryByText(EMPTY_ROOM_ATTACH)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Attach file' })).toBeNull();
  });

  it('shows nothing in a room whose members are all archived', () => {
    const gone = { ...atlas, status: 'archived' } as Agent;
    chat(roomEmpty({ members: [gone], agents: [gone, bea] }));
    expect(screen.queryByText(EMPTY_ROOM_ATTACH)).toBeNull();
  });

  it('shows nothing in an archived room', () => {
    chat(roomEmpty({ archived: true }), { files: false });
    expect(screen.queryByText(EMPTY_ROOM_ATTACH)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Attach file' })).toBeNull();
  });
});
