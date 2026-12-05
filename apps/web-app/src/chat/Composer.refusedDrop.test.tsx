import { fireEvent, render, screen } from '@testing-library/react';
import { ChatDropScope } from './ChatDropScope';
import { Composer } from './Composer';
import { png, resetAttachmentMocks, settle, uploadMock } from './composerAttachments-harness';
import { SharedImageProvider } from './sharedImageContext';
import { strayFileDrop } from './strayFileDrop';
import type { SharedFilesApi } from '../sharedFilesApi';

const OVERLAY = '.chat-drop-overlay';
const ARCHIVED = 'This chat is archived. Start a new chat to continue.';
const files = () => ({ types: ['Files'], files: [png('a.png')], dropEffect: 'copy' });

const access = {
  api: {
    uploadChatAttachment: uploadMock,
    deleteSharedFile: jest.fn(),
  } as unknown as SharedFilesApi,
  openFiles: jest.fn(),
};

/** A chat view (the stray-drop handlers) around a conversation with a composer, as ChatView builds it. */
function renderChat(props: Partial<React.ComponentProps<typeof Composer>>) {
  render(
    <SharedImageProvider value={access}>
      <div data-testid="view" {...strayFileDrop}>
        <header data-testid="header">Agent header</header>
        <ChatDropScope aria-label="Conversation with @dev">
          <div data-testid="thread">Thread</div>
          <Composer busy={false} onSend={jest.fn()} {...props} />
        </ChatDropScope>
      </div>
    </SharedImageProvider>,
  );
  return { thread: screen.getByTestId('thread'), header: screen.getByTestId('header') };
}

describe('a file dropped on a chat that refuses files (#1259)', () => {
  beforeEach(resetAttachmentMocks);

  it('archived chat: not-allowed cursor, drop cancelled, nothing attached, the reason shown', async () => {
    const { thread } = renderChat({
      disabled: true,
      disabledReason: ARCHIVED,
      attachments: { threadId: 'T1', onUnauthorized: jest.fn() },
    });
    const over = files();
    fireEvent.dragEnter(thread, { dataTransfer: over });
    expect(screen.getByRole('alert')).toHaveTextContent(`Can't add files here. `);
    expect(fireEvent.dragOver(thread, { dataTransfer: over })).toBe(false);
    expect(over.dropEffect).toBe('none');
    expect(fireEvent.drop(thread, { dataTransfer: files() })).toBe(false);
    await settle();
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
  });

  it('chat with no thread yet: says it is not ready, no overlay, not-allowed, nothing attached', async () => {
    const { thread, header } = renderChat({ attachments: { onUnauthorized: jest.fn() } });
    const over = files();
    fireEvent.dragEnter(thread, { dataTransfer: over });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This conversation is not ready for files yet. Try again in a moment.',
    );
    expect(document.querySelector(OVERLAY)).toBeNull();
    expect(fireEvent.dragOver(thread, { dataTransfer: over })).toBe(false);
    expect(over.dropEffect).toBe('none');
    expect(fireEvent.drop(thread, { dataTransfer: files() })).toBe(false);
    // The header is outside the conversation: the chat view cancels it, with no note of its own.
    expect(fireEvent.drop(header, { dataTransfer: files() })).toBe(false);
    await settle();
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('chat that takes files: the thread keeps the copy cursor and attaches', async () => {
    const { thread } = renderChat({ attachments: { threadId: 'T1', onUnauthorized: jest.fn() } });
    const over = files();
    fireEvent.dragEnter(thread, { dataTransfer: over });
    expect(document.querySelector(OVERLAY)).not.toBeNull();
    fireEvent.dragOver(thread, { dataTransfer: over });
    expect(over.dropEffect).toBe('copy');
    fireEvent.drop(thread, { dataTransfer: files() });
    await settle();
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('leaves a text drag alone over a refusing chat', () => {
    const { thread, header } = renderChat({ disabled: true, disabledReason: ARCHIVED });
    const text = { types: ['text/plain'], files: [], dropEffect: 'copy' };
    expect(fireEvent.dragOver(thread, { dataTransfer: text })).toBe(true);
    expect(text.dropEffect).toBe('copy');
    expect(fireEvent.drop(header, { dataTransfer: text })).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
