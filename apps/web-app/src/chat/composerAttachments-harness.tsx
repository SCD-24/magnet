import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SharedFilesApi } from '../sharedFilesApi';
import { Composer, type ComposerProps } from './Composer';
import { SharedImageProvider } from './sharedImageContext';

/** The message box. */
export function area(): HTMLTextAreaElement {
  return screen.getByRole('textbox') as HTMLTextAreaElement;
}

/** Replaces the draft. */
export function type(text: string): void {
  fireEvent.change(area(), { target: { value: text } });
}

const KIB = 1024;
const SHA256_HEX_LENGTH = 64;

/** One mebibyte. */
export const MIB = KIB * KIB;
/** Content hash of every uploaded row. */
export const SHA = 'a'.repeat(SHA256_HEX_LENGTH);
/** The row the upload route answers with. */
export const rowFor = (file: File, threadId: string) => ({
  path: `uploads/${threadId}/01JAAAAAAAAAAAAAAAAAAAAAAA-${file.name}`,
  size: file.size,
  sha256: SHA,
  version: 1,
  updated_at: '2025-01-02T03:04:05.000Z',
  last_actor: { kind: 'user' as const, id: 'u1' },
});
/** A small PNG file. */
export const png = (name = 'a.png') => new File(['bytes'], name, { type: 'image/png' });
/** The upload call. */
export const uploadMock = jest.fn();
/** The delete call. */
export const deleteMock = jest.fn();
/** The expired-session handler. */
export const onUnauthorized = jest.fn();
const access = {
  api: {
    uploadChatAttachment: uploadMock,
    deleteSharedFile: deleteMock,
  } as unknown as SharedFilesApi,
  openFiles: jest.fn(),
};

/** Renders a composer with attachments for thread T1. */
export function renderTray(over: Partial<ComposerProps> = {}) {
  const onSend = jest.fn();
  const view = render(
    <SharedImageProvider value={access}>
      <Composer
        busy={false}
        onSend={onSend}
        attachments={{ threadId: 'T1', onUnauthorized }}
        {...over}
      />
    </SharedImageProvider>,
  );
  return { onSend, ...view };
}

/** Lets pending uploads resolve. */
export const settle = () => act(async () => undefined);
/** The Send button. */
export const send = () => screen.getByRole('button', { name: 'Send' });
/** Names shown in the tray. */
export const trayNames = () =>
  within(screen.getByRole('list', { name: 'Attached files' }))
    .getAllByRole('listitem')
    .map((item) => item.querySelector('.composer-file-name')?.textContent);

/** Picks files with the attach control. */
export async function pick(...files: File[]) {
  fireEvent.change(screen.getByTestId('composer-file-input'), { target: { files } });
  await settle();
}

/** Fresh upload and delete mocks and object URL stubs; run before each test. */
export function resetAttachmentMocks(): void {
  jest.clearAllMocks();
  uploadMock.mockImplementation(async (threadId: string, file: File) => rowFor(file, threadId));
  deleteMock.mockResolvedValue(undefined);
  URL.createObjectURL = jest.fn((blob: Blob) => `blob:${(blob as File).name}`);
  URL.revokeObjectURL = jest.fn();
}
