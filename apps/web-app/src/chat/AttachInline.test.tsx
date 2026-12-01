import { fireEvent, render, screen, within } from '@testing-library/react';
import type { SharedFilesApi } from '../sharedFilesApi';
import { ChatDropScope } from './ChatDropScope';
import { Composer } from './Composer';
import { createRegistry } from './commands/registry';
import type { ComposerCommands } from './commands/composerCommands';
import {
  onUnauthorized,
  png,
  resetAttachmentMocks,
  settle,
  trayNames,
  uploadMock,
} from './composerAttachments-harness';
import { Markdown } from './Markdown';
import { SharedImageProvider } from './sharedImageContext';

const REPLY = 'I need the contract. [Upload it now](magnet://upload), then send your message.';
const REFUSAL = "Can't add files while /fork is running. Add them once the new chat opens.";

const access = {
  api: {
    uploadChatAttachment: uploadMock,
    deleteSharedFile: jest.fn(),
  } as unknown as SharedFilesApi,
  openFiles: jest.fn(),
};

function commandsOf(leaving?: string): ComposerCommands {
  return { surface: 'chat', registry: createRegistry([]), execute: jest.fn(), leaving };
}

interface ChatProps {
  label: string;
  threadId: string;
  reply?: string;
  attachments?: boolean;
  leaving?: string;
}

function Chat({ label, threadId, reply = REPLY, attachments = true, leaving }: ChatProps) {
  return (
    <ChatDropScope aria-label={label}>
      <Markdown text={reply} />
      <Composer
        busy={false}
        onSend={jest.fn()}
        attachments={attachments ? { threadId, onUnauthorized } : undefined}
        commands={leaving ? commandsOf(leaving) : undefined}
      />
    </ChatDropScope>
  );
}

function renderChat(props: Partial<ChatProps> = {}) {
  return render(
    <SharedImageProvider value={access}>
      <Chat label="Chat one" threadId="T1" {...props} />
    </SharedImageProvider>,
  );
}

const inline = () => screen.getByRole('button', { name: 'Attach file' });
const input = () => screen.getByTestId('composer-file-input');

describe('the Attach file button in an agent reply', () => {
  beforeEach(resetAttachmentMocks);
  afterEach(() => jest.restoreAllMocks());

  it('shows one button named Attach file, whatever the link text was', () => {
    renderChat();
    expect(inline()).toHaveTextContent(/^Attach file$/);
    expect(screen.queryByText('Upload it now')).toBeNull();
    expect(screen.getByText(/I need the contract\./)).toBeInTheDocument();
  });

  it('opens the file picker of its own composer on click', () => {
    const click = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    renderChat();
    fireEvent.click(inline());
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.contexts[0]).toBe(input());
  });

  it('moves focus to the message box once files are chosen, and adds them to the tray', async () => {
    jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    renderChat();
    fireEvent.click(inline());
    fireEvent.change(input(), { target: { files: [png('contract.png')] } });
    await settle();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
    expect(trayNames()).toEqual(['contract.png']);
  });

  it('does not move focus when the dialog is cancelled and files come from the paperclip later', async () => {
    jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (
      this: HTMLInputElement,
    ) {
      this.dispatchEvent(new Event('click'));
    });
    renderChat();
    fireEvent.click(inline());
    fireEvent.click(screen.getByRole('button', { name: 'Attach files' }));
    inline().focus();
    fireEvent.change(input(), { target: { files: [png('late.png')] } });
    await settle();
    expect(screen.getByRole('textbox', { name: 'Message' })).not.toHaveFocus();
    expect(trayNames()).toEqual(['late.png']);
  });

  it('does not move focus for files picked with the paperclip alone', async () => {
    jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    renderChat();
    screen.getByRole('button', { name: 'Attach files' }).focus();
    fireEvent.change(input(), { target: { files: [png('clip.png')] } });
    await settle();
    expect(screen.getByRole('textbox', { name: 'Message' })).not.toHaveFocus();
  });

  it('refuses with the usual line and opens no dialog while a command leaves the chat', () => {
    const click = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    renderChat({ leaving: 'fork' });
    expect(inline()).toHaveAttribute('aria-disabled', 'true');
    expect(inline()).not.toBeDisabled();
    fireEvent.click(inline());
    expect(click).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
  });

  it('shows the link text, no button, when the composer takes no files', () => {
    renderChat({ attachments: false });
    expect(screen.queryByRole('button', { name: 'Attach file' })).toBeNull();
    expect(screen.getByText(/Upload it now/)).toBeInTheDocument();
    expect(document.querySelector('a')).toBeNull();
  });

  it('shows the link text, no button, outside a chat', () => {
    render(<Markdown text={REPLY} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/Upload it now/)).toBeInTheDocument();
  });

  it.each(['magnet://upload?x=1', 'magnet://Upload', 'magnet://upload/', 'magnet://uploads'])(
    'does not turn %s into the button',
    (href) => {
      renderChat({ reply: `[x](${href})` });
      expect(screen.queryByRole('button', { name: 'Attach file' })).toBeNull();
      expect(document.querySelector(`a[href="${href}"]`)).toBeNull();
    },
  );

  it('opens the picker of its own chat only, with two chats mounted', () => {
    const click = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    render(
      <SharedImageProvider value={access}>
        <Chat label="Chat one" threadId="T1" />
        <Chat label="Chat two" threadId="T2" reply="Second: [a](magnet://upload)" />
      </SharedImageProvider>,
    );
    const two = screen.getByRole('region', { name: 'Chat two' });
    fireEvent.click(within(two).getByRole('button', { name: 'Attach file' }));
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.contexts[0]).toBe(within(two).getByTestId('composer-file-input'));
  });
});
