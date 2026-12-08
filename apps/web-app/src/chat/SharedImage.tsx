import { useEffect, useState, type MouseEvent } from 'react';
import { ApiError } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { ViewableImage } from './ImageViewer';
import { useSharedImageAccess, type SharedImageAccess } from './sharedImageContext';

/** Prefix of an image src that refers to one of the user's shared files. */
export const SHARED_SRC_PREFIX = '/shared/';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/**
 * True for the image types shown inline (png, jpeg, gif, webp). SVG is excluded: it can carry script.
 * @param type - a media type, as the client or the blob states it.
 */
export function isImageType(type: string): boolean {
  return IMAGE_TYPES.has(type.toLowerCase());
}

/** A file the agent just wrote may not have synced yet: 500, 1000, 2000, 4000, 8000 ms (~15 s). */
const RETRY_BASE_MS = 500;
const RETRY_FACTOR = 2;
const MAX_RETRIES = 5;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Result of useSharedImage: an object URL, or the signal to show something else. */
export type ImageState =
  { path: string; kind: 'image'; url: string } | { path: string; kind: 'fallback' };

function isUnsafePath(path: string): boolean {
  if (!path || path.includes('\\') || SCHEME.test(path)) return true;
  return path.split('/').some((segment) => segment === '' || segment === '..');
}

/** The relative path of a `/shared/<path>` src, or undefined when it is not a safe one. */
function sharedPathOf(src: string): string | undefined {
  try {
    const raw = src.slice(SHARED_SRC_PREFIX.length);
    const decoded = decodeURIComponent(raw);
    return isUnsafePath(raw) || isUnsafePath(decoded) ? undefined : decoded;
  } catch {
    return undefined;
  }
}

/** Liveness of one load; `wake` ends a pending backoff wait early. */
type Live = { on: boolean; wake?: () => void };

function sleep(ms: number, live: Live): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    live.wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

/** Downloads `path`, retrying only not_found with backoff; undefined once it gives up or is stale. */
async function fetchWithRetry(
  api: SharedFilesApi,
  path: string,
  live: Live,
  maxRetries: number,
): Promise<Blob | undefined> {
  for (let attempt = 0; live.on; attempt++) {
    try {
      return (await api.downloadSharedFile(path)).blob;
    } catch (error) {
      const retry = error instanceof ApiError && error.code === 'not_found';
      if (!retry || attempt >= maxRetries) return undefined;
      await sleep(RETRY_BASE_MS * RETRY_FACTOR ** attempt, live);
    }
  }
  return undefined;
}

/**
 * Loads the file as an object URL (revoked on unmount or path change); undefined while loading.
 * Only an allowlisted blob type becomes a URL; anything else, or a failure, is a fallback.
 * @param api - the shared-files client.
 * @param path - the file to load.
 * @param maxRetries - how often a not_found is retried; 0 for files that are not being synced.
 */
export function useSharedImage(
  api: SharedFilesApi,
  path: string,
  maxRetries = MAX_RETRIES,
): ImageState | undefined {
  const [state, setState] = useState<ImageState>();
  useEffect(() => {
    const live: Live = { on: true };
    let objectUrl: string | undefined;
    void fetchWithRetry(api, path, live, maxRetries).then((blob) => {
      if (!live.on) return;
      if (!blob || !isImageType(blob.type)) return setState({ path, kind: 'fallback' });
      objectUrl = URL.createObjectURL(blob);
      setState({ path, kind: 'image', url: objectUrl });
    });
    return () => {
      live.on = false;
      live.wake?.();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, path, maxRetries]);
  return state?.path === path ? state : undefined;
}

function FallbackLink({ src, label, open }: { src: string; label: string; open?: () => void }) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (!open) return;
    event.preventDefault();
    open();
  };
  return <a href={src} onClick={onClick}>{`Image: ${label}`}</a>;
}

const BUTTON_STYLE = { background: 'none', border: 0, padding: 0, cursor: 'pointer' } as const;
const IMAGE_STYLE = { maxWidth: '100%', height: 'auto' } as const;

function ImageButton({ url, alt, name }: { url: string; alt: string; name: string }) {
  return (
    <ViewableImage
      url={url}
      alt={alt}
      name={name}
      className="md-shared-image"
      buttonStyle={BUTTON_STYLE}
      imgStyle={IMAGE_STYLE}
    />
  );
}

function LoadedImage({
  src,
  path,
  alt,
  access,
}: {
  src: string;
  path: string;
  alt: string;
  access: SharedImageAccess;
}) {
  const state = useSharedImage(access.api, path);
  if (!state) return <span role="status">Loading image…</span>;
  if (state.kind === 'fallback')
    return <FallbackLink src={src} label={alt} open={access.openFiles} />;
  return <ImageButton url={state.url} alt={alt} name={path.slice(path.lastIndexOf('/') + 1)} />;
}

/**
 * An image written as `/shared/<path>`: the user's own shared file shown inline, loaded through
 * the authenticated shared-files client. Clicking it opens the image in a viewer (Download is a
 * button there). Unsafe paths show as text; without the client, on a non-image file or on a failure
 * it is a link that opens the Shared files view.
 * @param props - the markdown src (starting `/shared/`) and alt text.
 * @returns the image, a placeholder, or the fallback.
 */
export function SharedImage({ src, alt }: { src: string; alt?: string }) {
  const access = useSharedImageAccess();
  const path = sharedPathOf(src);
  if (path === undefined) return <>{'Image: unavailable'}</>;
  const label = alt || path.slice(path.lastIndexOf('/') + 1);
  if (!access) return <FallbackLink src={src} label={label} />;
  return <LoadedImage src={src} path={path} alt={label} access={access} />;
}
