import { ulid } from 'ulid';

const KIB = 1024;
const MIB = KIB * KIB;
const MS_PER_SECOND = 1000;
const UPLOAD_MAX_MIB = 25;
const RATE_WINDOW_SECONDS = 60;
const NAME_MAX_CHARS = 50;
const THREAD_ID_MAX_CHARS = 64;

/** Shared-file prefix reserved for chat attachments; only the upload route may create files there. */
export const UPLOADS_PREFIX = 'uploads/';
/** Most bytes one uploaded attachment may hold (within the 100 MiB per-file and 5 GiB quota limits). */
export const UPLOAD_MAX_BYTES = UPLOAD_MAX_MIB * MIB;
/** Most uploads one user may start within {@link UPLOAD_RATE_WINDOW_MS}. */
export const UPLOAD_RATE_MAX = 30;
/** Length of the upload rate window, in ms. */
export const UPLOAD_RATE_WINDOW_MS = RATE_WINDOW_SECONDS * MS_PER_SECOND;
/** Most uploads one user may have buffering in memory at once. */
export const UPLOAD_USER_CONCURRENCY = 4;
/** Most uploads this process may have buffering in memory at once (bounds memory to 8 x 25 MiB). */
export const UPLOAD_GLOBAL_CONCURRENCY = 8;

const THREAD_ID_RE = new RegExp(`^[A-Za-z0-9_-]{1,${String(THREAD_ID_MAX_CHARS)}}$`);

/** Why an upload was refused before its body was read. */
export type UploadRefusal = 'rate_limited' | 'busy';

/**
 * Whether a normalised shared path lies under the reserved uploads prefix.
 * @param path - normalised shared path.
 */
export const isUploadsPath = (path: string): boolean => path.startsWith(UPLOADS_PREFIX);

/**
 * Whether `id` is acceptable as the thread segment of an upload path.
 * @param id - client-supplied thread id.
 */
export const isThreadId = (id: string): boolean => THREAD_ID_RE.test(id);

/**
 * Reduce a client file name to a safe single path segment: base name only, no leading dots, and
 * only letters, digits, space, dot, dash and underscore.
 * @param name - client-supplied file name.
 * @returns the cleaned name, or `file` when nothing is left.
 */
export function safeUploadName(name: string): string {
  const base = name.normalize('NFC').split(/[/\\]/).pop() ?? '';
  const cleaned = base
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/^[.\s]+/, '')
    .slice(0, NAME_MAX_CHARS);
  return cleaned === '' ? 'file' : cleaned;
}

/**
 * Generate a collision-free upload path `uploads/<threadId>/<ulid>-<safe name>`.
 * @param threadId - validated thread id ({@link isThreadId}).
 * @param name - client file name (sanitised here).
 * @param id - unique id; a fresh ULID unless a test supplies one.
 */
export const uploadPath = (threadId: string, name: string, id: string = ulid()): string =>
  `${UPLOADS_PREFIX}${threadId}/${id}-${safeUploadName(name)}`;

/**
 * In-process upload limiter: a sliding-window rate per user plus caps on uploads buffering at
 * once, per user and overall. State is per process (per platform-api instance), not shared.
 */
export class UploadGuard {
  private readonly starts = new Map<string, number[]>();
  private readonly active = new Map<string, number>();
  private total = 0;

  /** @param now - clock in ms; defaults to `Date.now`. */
  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Admit an upload or say why not.
   * @param userId - uploading user.
   * @returns a release function to call when the upload ends, or the refusal.
   */
  acquire(userId: string): (() => void) | UploadRefusal {
    const cutoff = this.now() - UPLOAD_RATE_WINDOW_MS;
    const recent = (this.starts.get(userId) ?? []).filter((t) => t > cutoff);
    this.starts.set(userId, recent);
    if (recent.length >= UPLOAD_RATE_MAX) return 'rate_limited';
    const mine = this.active.get(userId) ?? 0;
    if (mine >= UPLOAD_USER_CONCURRENCY || this.total >= UPLOAD_GLOBAL_CONCURRENCY) return 'busy';
    recent.push(this.now());
    this.active.set(userId, mine + 1);
    this.total += 1;
    return () => {
      this.total -= 1;
      const left = (this.active.get(userId) ?? 1) - 1;
      if (left <= 0) this.active.delete(userId);
      else this.active.set(userId, left);
    };
  }
}
