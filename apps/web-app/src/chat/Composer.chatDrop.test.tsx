import { act, fireEvent, render, screen } from '@testing-library/react';
import { ChatDropScope } from './ChatDropScope';
import { createRegistry } from './commands/registry';
import type { ComposerCommands } from './commands/composerCommands';
import { Composer } from './Composer';
import {
  png,
  resetAttachmentMocks,
  settle,
  trayNames,
  uploadMock,
  onUnauthorized,
} from './composerAttachments-harness';
import { SharedImageProvider } from './sharedImageContext';
import type { SharedFilesApi } from '../sharedFilesApi';

const OVERLAY = '.chat-drop-overlay';
const FILES = (...files: File[]) => ({ types: ['Files'], files, dropEffect: 'copy' });

function api(): React.ComponentProps<typeof SharedImageProvider>['value'] {
  return {
    api: {
      uploadChatAttachment: uploadMock,
      deleteSharedFile: jest.fn(),
    } as unknown as SharedFilesApi,
    openFiles: jest.fn(),
  };
}

function renderChat(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const view = render(
    <SharedImageProvider value={api()}>
      <header data-testid="header">Agent header</header>
      <ChatDropScope aria-label="Conversation with @dev">
        <div data-testid="thread">Thread</div>
        <Composer
          busy={false}
          onSend={jest.fn()}
          attachments={{ threadId: 'T1', onUnauthorized }}
          {...props}
        />
      </ChatDropScope>
    </SharedImageProvider>,
  );
  const scope = screen.getByRole('region', { name: 'Conversation with @dev' });
  return { ...view, scope, thread: screen.getByTestId('thread') };
}

function commandsOf(leaving?: string): ComposerCommands {
  return { surface: 'chat', registry: createRegistry([]), execute: jest.fn(), leaving };
}

describe('dropping files anywhere on the chat', () => {
  beforeEach(resetAttachmentMocks);

  it('attaches a file dropped on the thread, once', async () => {
    const { thread } = renderChat();
    const dataTransfer = FILES(png('thread.png'));
    fireEvent.dragEnter(thread, { dataTransfer });
    fireEvent.drop(thread, { dataTransfer });
    await settle();
    expect(trayNames()).toEqual(['thread.png']);
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });

  it('attaches a file dropped on the composer box once, not once per target', async () => {
    const { container } = renderChat();
    const box = container.querySelector('.composer-box') as HTMLElement;
    const dataTransfer = FILES(png('box.png'));
    fireEvent.dragEnter(box, { dataTransfer });
    fireEvent.drop(box, { dataTransfer });
    await settle();
    expect(trayNames()).toEqual(['box.png']);
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });

  it('shows the overlay while files are over the chat, and not the box highlight', () => {
    const { container, thread } = renderChat();
    const dataTransfer = FILES(png());
    fireEvent.dragEnter(thread, { dataTransfer });
    const overlay = container.querySelector(OVERLAY);
    expect(overlay).toHaveTextContent('Drop files to attach');
    expect(overlay).toHaveTextContent('Agents can read them.');
    expect(overlay).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelector('.composer-box')).not.toHaveClass('composer-box-dragging');
  });

  it('puts the overlay inside the conversation, not over the header', () => {
    const { scope, thread } = renderChat();
    fireEvent.dragEnter(thread, { dataTransfer: FILES(png()) });
    expect(scope.querySelector(OVERLAY)).not.toBeNull();
    expect(screen.getByTestId('header').querySelector(OVERLAY)).toBeNull();
  });

  it('hides the overlay when the drag leaves the chat, and after a drop', () => {
    const { container, thread } = renderChat();
    const dataTransfer = FILES(png());
    fireEvent.dragEnter(thread, { dataTransfer });
    fireEvent.dragLeave(thread, { dataTransfer });
    expect(container.querySelector(OVERLAY)).toBeNull();
    fireEvent.dragEnter(thread, { dataTransfer });
    fireEvent.drop(thread, { dataTransfer });
    expect(container.querySelector(OVERLAY)).toBeNull();
  });

  it('hides the overlay when the drag is cancelled', () => {
    const { container, thread } = renderChat();
    fireEvent.dragEnter(thread, { dataTransfer: FILES(png()) });
    expect(container.querySelector(OVERLAY)).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event('dragend'));
    });
    expect(container.querySelector(OVERLAY)).toBeNull();
  });

  it('shows nothing for a drag that carries no files', () => {
    const { container, thread } = renderChat();
    fireEvent.dragEnter(thread, { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(container.querySelector(OVERLAY)).toBeNull();
  });

  it('refuses while a command that opens another chat runs: no overlay, no file, not-allowed', async () => {
    const { container, thread } = renderChat({ commands: commandsOf('fork') });
    const dataTransfer = FILES(png());
    fireEvent.dragEnter(thread, { dataTransfer });
    fireEvent.dragOver(thread, { dataTransfer });
    expect(container.querySelector(OVERLAY)).toBeNull();
    expect(dataTransfer.dropEffect).toBe('none');
    fireEvent.drop(thread, { dataTransfer });
    await settle();
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent("Can't add files while /fork is running");
  });

  it('does nothing where the composer takes no files', async () => {
    const { container, thread } = renderChat({ attachments: undefined });
    const dataTransfer = FILES(png());
    fireEvent.dragEnter(thread, { dataTransfer });
    expect(container.querySelector(OVERLAY)).toBeNull();
    fireEvent.drop(thread, { dataTransfer });
    await settle();
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('keeps the box as the drop target for a composer outside a chat', async () => {
    const { container } = render(
      <SharedImageProvider value={api()}>
        <Composer
          busy={false}
          onSend={jest.fn()}
          attachments={{ threadId: 'T1', onUnauthorized }}
        />
      </SharedImageProvider>,
    );
    const box = container.querySelector('.composer-box') as HTMLElement;
    const dataTransfer = FILES(png('alone.png'));
    fireEvent.dragEnter(box, { dataTransfer });
    expect(box).toHaveClass('composer-box-dragging');
    expect(container.querySelector(OVERLAY)).toBeNull();
    fireEvent.drop(box, { dataTransfer });
    await settle();
    expect(trayNames()).toEqual(['alone.png']);
  });
});
