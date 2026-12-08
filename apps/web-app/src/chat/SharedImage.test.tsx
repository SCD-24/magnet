import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../api';
import type { DownloadedFile, SharedFilesApi } from '../sharedFilesApi';
import { Markdown } from './Markdown';
import { SharedImageProvider } from './sharedImageContext';

const png = (): DownloadedFile => ({ blob: new Blob(['x'], { type: 'image/png' }), name: 'a.png' });
const notFound = (): ApiError => new ApiError(404, 'not_found');

let download: jest.Mock;
let openFiles: jest.Mock;
let revoke: jest.Mock;

function renderMd(text: string, provided = true): HTMLElement {
  const api = { downloadSharedFile: download } as unknown as SharedFilesApi;
  const md = <Markdown text={text} />;
  return render(
    provided ? <SharedImageProvider value={{ api, openFiles }}>{md}</SharedImageProvider> : md,
  ).container;
}

beforeEach(() => {
  jest.useFakeTimers();
  download = jest.fn().mockResolvedValue(png());
  openFiles = jest.fn();
  revoke = jest.fn();
  URL.createObjectURL = jest.fn(() => 'blob:shared-1');
  URL.revokeObjectURL = revoke;
});

afterEach(() => {
  jest.useRealTimers();
});

describe('shared images in markdown', () => {
  it('shows a /shared png inline through the authenticated client', async () => {
    const root = renderMd('![chart](/shared/out/a%20b.png)');
    expect(screen.getByRole('status')).toBeInTheDocument();
    const img = await screen.findByRole('img', { name: 'chart' });
    expect(img).toHaveAttribute('src', 'blob:shared-1');
    expect(download).toHaveBeenCalledWith('out/a b.png');
    expect(root.querySelector('a')).toBeNull();
  });

  it('uses the file name as alt when the markdown has none', async () => {
    renderMd('![](/shared/out/a.png)');
    expect(await screen.findByRole('img', { name: 'a.png' })).toBeInTheDocument();
  });

  it('opens the image in a viewer, not the Files view, from the image button', async () => {
    renderMd('![chart](/shared/a.png)');
    fireEvent.click(await screen.findByRole('button', { name: 'View image: chart' }));
    expect(screen.getByRole('dialog', { name: 'Image preview: a.png' })).toBeInTheDocument();
    expect(openFiles).not.toHaveBeenCalled();
  });

  it('keeps an external image as a link and fetches nothing', () => {
    const root = renderMd('![x](https://img.test/a.png)');
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('a')).toHaveAttribute('href', 'https://img.test/a.png');
    expect(download).not.toHaveBeenCalled();
  });

  it.each([
    '![x](data:image/png;base64,AAAA)',
    '![x](/shared/../secret.png)',
    '![x](/shared/a/%2e%2e/b.png)',
    '![x](/shared/a%5Cb.png)',
    '![x](/shared/https://evil.test/a.png)',
    '![x](/shared/)',
  ])('renders %s as unavailable text and fetches nothing', (md) => {
    const root = renderMd(md);
    expect(root.querySelector('img, a, [role="status"]')).toBeNull();
    expect(root).toHaveTextContent('Image: ');
    expect(download).not.toHaveBeenCalled();
  });

  it('does not turn a /shared markdown link into a link', () => {
    const root = renderMd('[f](/shared/a.png)');
    expect(root.querySelector('a')).toBeNull();
  });

  it('retries a not-found file with backoff, then shows it', async () => {
    download.mockRejectedValueOnce(notFound()).mockResolvedValueOnce(png());
    renderMd('![chart](/shared/a.png)');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('status')).toBeInTheDocument();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(500);
    });
    expect(screen.getByRole('img', { name: 'chart' })).toBeInTheDocument();
    expect(download).toHaveBeenCalledTimes(2);
  });

  it('falls back to a link that opens the Files view once retries run out', async () => {
    download.mockRejectedValue(notFound());
    renderMd('![chart](/shared/a.png)');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20_000);
    });
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Image: chart' }));
    expect(openFiles).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(6);
  });

  it('falls back immediately on other errors without retrying', async () => {
    download.mockRejectedValue(new ApiError(401, 'unauthorized'));
    renderMd('![chart](/shared/a.png)');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('link', { name: 'Image: chart' })).toBeInTheDocument();
    expect(download).toHaveBeenCalledTimes(1);
  });

  it.each(['image/svg+xml', 'text/html', ''])(
    'links a %p response instead of showing it',
    async (type) => {
      download.mockResolvedValue({ blob: new Blob(['x'], { type }), name: 'a' });
      const root = renderMd('![chart](/shared/a.svg)');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(root.querySelector('img')).toBeNull();
      expect(screen.getByRole('link', { name: 'Image: chart' })).toBeInTheDocument();
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    },
  );

  it('renders a link and fetches nothing without a provider', () => {
    const root = renderMd('![chart](/shared/a.png)', false);
    expect(root.querySelector('img')).toBeNull();
    expect(screen.getByRole('link', { name: 'Image: chart' })).toBeInTheDocument();
    expect(download).not.toHaveBeenCalled();
  });

  it('revokes the object URL on unmount', async () => {
    const view = render(
      <SharedImageProvider
        value={{ api: { downloadSharedFile: download } as unknown as SharedFilesApi, openFiles }}
      >
        <Markdown text="![chart](/shared/a.png)" />
      </SharedImageProvider>,
    );
    await screen.findByRole('img');
    expect(revoke).not.toHaveBeenCalled();
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:shared-1');
  });

  it('clears the pending retry timer and stops fetching when unmounted during backoff', async () => {
    download.mockRejectedValue(notFound());
    const view = render(
      <SharedImageProvider
        value={{ api: { downloadSharedFile: download } as unknown as SharedFilesApi, openFiles }}
      >
        <Markdown text="![chart](/shared/a.png)" />
      </SharedImageProvider>,
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(jest.getTimerCount()).toBe(1);
    view.unmount();
    expect(jest.getTimerCount()).toBe(0);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20_000);
    });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('does not create an object URL when unmounted before the bytes arrive', async () => {
    let resolve: (file: DownloadedFile) => void = () => undefined;
    download.mockReturnValue(new Promise<DownloadedFile>((r) => (resolve = r)));
    const view = render(
      <SharedImageProvider
        value={{ api: { downloadSharedFile: download } as unknown as SharedFilesApi, openFiles }}
      >
        <Markdown text="![chart](/shared/a.png)" />
      </SharedImageProvider>,
    );
    view.unmount();
    await act(async () => {
      resolve(png());
      await Promise.resolve();
    });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
