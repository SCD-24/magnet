import { act, fireEvent, screen } from '@testing-library/react';
import {
  MIB,
  pick,
  renderTray,
  resetAttachmentMocks,
  settle,
  trayNames,
  uploadMock,
} from './composerAttachments-harness';
import * as shrink from './shrinkImage';

jest.mock('./shrinkImage', () => ({
  ...jest.requireActual<typeof import('./shrinkImage')>('./shrinkImage'),
  shrinkImage: jest.fn(),
}));
const shrinkMock = jest.mocked(shrink.shrinkImage);

function big(name: string, type = 'image/png', size = 5 * MIB): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

describe('a big image in the tray (#540 item 5)', () => {
  beforeEach(() => {
    resetAttachmentMocks();
    shrinkMock.mockReset();
  });

  it('uploads the smaller copy under the same name and says it was made smaller', async () => {
    const small = new File(['y'], 'shot.png', { type: 'image/png' });
    shrinkMock.mockResolvedValue(small);
    renderTray();
    await pick(big('shot.png'));
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(uploadMock.mock.calls[0]?.[1]).toBe(small);
    expect(trayNames()).toEqual(['shot.png']);
    expect(screen.getByText('Made smaller for the model')).toBeInTheDocument();
    expect(screen.queryByText('Too large for the model to see')).toBeNull();
  });

  it('shows that it is working, and uploads only when the copy is ready', async () => {
    let finish: (file: File) => void = () => undefined;
    shrinkMock.mockReturnValue(new Promise<File>((resolve) => (finish = resolve)));
    renderTray();
    await pick(big('shot.png'));
    expect(screen.getByText('Making it smaller for the model…')).toBeInTheDocument();
    expect(uploadMock).not.toHaveBeenCalled();
    await act(async () => finish(new File(['y'], 'shot.png', { type: 'image/png' })));
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });

  it('uploads the original and keeps the warning when it cannot be made smaller', async () => {
    const original = big('huge.png');
    shrinkMock.mockImplementation((file) => Promise.resolve(file));
    renderTray();
    await pick(original);
    expect(uploadMock.mock.calls[0]?.[1]).toBe(original);
    expect(screen.getByText('Too large for the model to see')).toBeInTheDocument();
  });

  it('does not upload an image removed while it was being made smaller', async () => {
    let finish: (file: File) => void = () => undefined;
    shrinkMock.mockReturnValue(new Promise<File>((resolve) => (finish = resolve)));
    renderTray();
    await pick(big('shot.png'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove shot.png' }));
    await act(async () => finish(new File(['y'], 'shot.png', { type: 'image/png' })));
    await settle();
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('leaves an image under the limit alone', async () => {
    shrinkMock.mockImplementation((file) => Promise.resolve(file));
    renderTray();
    await pick(big('ok.png', 'image/png', MIB));
    expect(screen.queryByText(/for the model/)).toBeNull();
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });
});
