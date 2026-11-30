import { ApiError } from '../../api';
import { saveFile } from '../../files/download';
import {
  chatCommands,
  createHelpCommand,
  EMPTY_EXPORT_TEXT,
  EXPORT_FAILED_TEXT,
  NO_REPLY_TEXT,
} from './chatCommands';
import { chatContext, lastCard, roomContext, run } from './commandContext-harness';
import { createRegistry } from './registry';
import { FILES_ATTACHED_BODY, FILES_ATTACHED_TITLE } from './threadCommandSupport';

jest.mock('../../files/download', () => ({ saveFile: jest.fn() }));

const save = jest.mocked(saveFile);
const writeText = jest.fn();

beforeEach(() => {
  save.mockReset();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});

function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
}

function event(id: string, type: string, payload: Record<string, unknown>) {
  return { id, type, payload: { threadId: 'TH1', ...payload } };
}

describe('/help', () => {
  const registry = createRegistry(
    [createHelpCommand((surface) => registry.list(surface))],
    chatCommands,
  );

  it('lists the commands of this surface with hints and aliases', async () => {
    const ctx = chatContext();
    await run(registry.list('chat'), 'help', ctx);
    expect(lastCard(ctx).items).toContainEqual({
      label: '/new',
      detail: 'Start a new chat (also /clear)',
    });
    expect(lastCard(ctx).items?.map((item) => item.label)).toContain('/stop [@handle]');
  });

  it('leaves out /new in a room', async () => {
    const ctx = roomContext();
    await run(registry.list('room'), 'help', ctx);
    expect(lastCard(ctx).items?.map((item) => item.label)).not.toContain('/new');
  });
});

describe('/new, /attach and /files', () => {
  it('call their context action', async () => {
    const ctx = chatContext();
    await run(chatCommands, 'new', ctx);
    await run(chatCommands, 'attach', ctx);
    await run(chatCommands, 'files', ctx);
    expect(ctx.navigation.newChat).toHaveBeenCalledTimes(1);
    expect(ctx.openFilePicker).toHaveBeenCalledTimes(1);
    expect(ctx.navigation.openSharedFiles).toHaveBeenCalledTimes(1);
  });

  it('/new refuses while files are attached: the new chat would not have them', async () => {
    const ctx = chatContext();
    ctx.attachedFiles.mockReturnValue(1);
    await run(chatCommands, 'new', ctx);
    expect(ctx.navigation.newChat).not.toHaveBeenCalled();
    expect(lastCard(ctx)).toEqual({
      title: FILES_ATTACHED_TITLE,
      body: FILES_ATTACHED_BODY,
      tone: 'error',
    });
  });

  it('offers /new (alias /clear) in 1:1 chats only', () => {
    const registry = createRegistry(chatCommands);
    expect(registry.find('clear', 'chat')?.name).toBe('new');
    expect(registry.find('new', 'room')).toBeUndefined();
  });
});

describe('/copy', () => {
  it('copies the last agent reply', async () => {
    const ctx = chatContext();
    ctx.lastAgentReply.mockReturnValue('the answer');
    await run(chatCommands, 'copy', ctx);
    expect(writeText).toHaveBeenCalledWith('the answer');
    expect(lastCard(ctx)).toEqual({ title: 'Copied' });
  });

  it('says so when there is no reply', async () => {
    const ctx = chatContext();
    await run(chatCommands, 'copy', ctx);
    expect(writeText).not.toHaveBeenCalled();
    expect(lastCard(ctx)).toEqual({ title: NO_REPLY_TEXT });
  });

  it('shows the text when the clipboard refuses', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    const ctx = chatContext();
    ctx.lastAgentReply.mockReturnValue('the answer');
    await run(chatCommands, 'copy', ctx);
    expect(lastCard(ctx)).toEqual({ title: "Couldn't copy", body: 'the answer', tone: 'error' });
  });
});

describe('/export', () => {
  const agentMessage = {
    type: 'agent_message',
    id: 'E3',
    thread_id: 'TH1',
    sender_agent_id: 'A1',
    recipient_agent_id: 'A2',
    correlation_id: 'C1',
    hop: 1,
    text: 'check this',
    created_at: '2026-01-01T10:02:00Z',
  };

  it('pages to the end and downloads the messages as Markdown', async () => {
    const ctx = chatContext();
    const files = [{ name: 'a.txt' }];
    ctx.api.getThreadEvents
      .mockResolvedValueOnce({
        events: [
          event('E1', 'message.received', { text: 'hi', attachments: files }),
          event('E2', 'task.created', { taskId: 'T1' }),
        ],
        nextAfter: 'E2',
      })
      .mockResolvedValueOnce({
        events: [agentMessage, event('E4', 'agent.reply', { text: 'done', agentId: 'A1' })],
        nextAfter: null,
      });
    await run(chatCommands, 'export', ctx);
    expect(ctx.api.getThreadEvents.mock.calls).toEqual([
      ['TH1', { after: undefined, limit: 200 }],
      ['TH1', { after: 'E2', limit: 200 }],
    ]);
    const file = save.mock.calls[0]?.[0];
    expect(file?.name).toBe('thread-TH1.md');
    expect(await blobText(file?.blob as Blob)).toBe(
      '# Conversation\n\n## You\n\nhi\n\nAttachments: a.txt\n\n' +
        '## @dev to @ops (2026-01-01T10:02:00Z)\n\ncheck this\n\n## @dev\n\ndone\n',
    );
  });

  it('downloads nothing for a thread without messages', async () => {
    const ctx = roomContext();
    ctx.api.getThreadEvents.mockResolvedValue({ events: [], nextAfter: null });
    await run(chatCommands, 'export', ctx);
    expect(save).not.toHaveBeenCalled();
    expect(lastCard(ctx)).toEqual({ title: EMPTY_EXPORT_TEXT });
  });

  it.each([
    ['a failed later page', new Error('offline'), EXPORT_FAILED_TEXT],
    [
      'an expired session',
      new ApiError(401, 'unauthorized'),
      'Your session expired. Sign in again.',
    ],
  ])('reports %s and downloads nothing', async (_what, error, title) => {
    const ctx = chatContext();
    ctx.api.getThreadEvents
      .mockResolvedValueOnce({ events: [], nextAfter: 'E2' })
      .mockRejectedValueOnce(error);
    await run(chatCommands, 'export', ctx);
    expect(save).not.toHaveBeenCalled();
    expect(lastCard(ctx)).toEqual({ title, tone: 'error' });
  });

  it('stops when the cursor does not advance', async () => {
    const ctx = chatContext();
    ctx.api.getThreadEvents.mockResolvedValue({ events: [], nextAfter: 'E2' });
    await run(chatCommands, 'export', ctx);
    expect(ctx.api.getThreadEvents).toHaveBeenCalledTimes(2);
    expect(lastCard(ctx).title).toBe(EXPORT_FAILED_TEXT);
  });
});
