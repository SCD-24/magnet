import { fireEvent, render, screen } from '@testing-library/react';
import { ChatDropScope } from './ChatDropScope';
import { Composer } from './Composer';
import { strayFileDrop } from './strayFileDrop';
import {
  png,
  resetAttachmentMocks,
  settle,
  trayNames,
  uploadMock,
  onUnauthorized,
} from './composerAttachments-harness';
import { SharedImageProvider } from './sharedImageContext';

const FILES = (...files: File[]) => ({ types: ['Files'], files, dropEffect: 'copy' });

describe('the chat view cancelling stray file drops', () => {
  beforeEach(resetAttachmentMocks);

  it('leaves a drop on the thread to the composer, which attaches it once', async () => {
    render(
      <SharedImageProvider
        value={{
          api: { uploadChatAttachment: uploadMock, deleteSharedFile: jest.fn() } as never,
          openFiles: jest.fn(),
        }}
      >
        <div {...strayFileDrop}>
          <ChatDropScope aria-label="Conversation with @dev">
            <div data-testid="thread">Thread</div>
            <Composer
              busy={false}
              onSend={jest.fn()}
              attachments={{ threadId: 'T1', onUnauthorized }}
            />
          </ChatDropScope>
        </div>
      </SharedImageProvider>,
    );
    const thread = screen.getByTestId('thread');
    const dataTransfer = FILES(png('thread.png'));
    fireEvent.dragEnter(thread, { dataTransfer });
    fireEvent.dragOver(thread, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe('copy');
    fireEvent.drop(thread, { dataTransfer });
    await settle();
    expect(trayNames()).toEqual(['thread.png']);
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });
});
