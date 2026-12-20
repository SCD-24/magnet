import { ulid } from 'ulid';

const KIB = 1024;
const MIB = KIB * KIB;
const MS_PER_SECOND = 1000;
const UPLOAD_MAX_MIB = 25;
const RATE_WINDOW_SECONDS = 60;
const NAME_MAX_CHARS = 50;
const THREAD_ID_MAX_CHARS = 64;

export const UPLOADS_PREFIX = 'uploads/';
export const UPLOAD_MAX_BYTES = UPLOAD_MAX_MIB * MIB;
export const UPLOAD_RATE_MAX = 30;
export const UPLOAD_RATE_WINDOW_MS = RATE_WINDOW_SECONDS * MS_PER_SECOND;
export const UPLOAD_USER_CONCURRENCY = 4;
export const UPLOAD_GLOBAL_CONCURRENCY = 8;

const THREAD_ID_RE = new RegExp(`^[A-Za-z0-9_-]{1,${String(THREAD_ID_MAX_CHARS)}}$`);

export type UploadRefusal = 'rate_limited' | 'busy';

export const isUploadsPath = (path: string): boolean => path.startsWith(UPLOADS_PREFIX);

export const isThreadId = (id: string): boolean => THREAD_ID_RE.test(id);

export function safeUploadName(name: string): string {
  const base = name.normalize('NFC').split(/[/\\]/).pop() ?? '';
  const cleaned = base
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/^[.\s]+/, '')
    .slice(0, NAME_MAX_CHARS);
  return cleaned === '' ? 'file' : cleaned;
}

export const uploadPath = (threadId: string, name: string, id: string = ulid()): string =>
  `${UPLOADS_PREFIX}${threadId}/${id}-${safeUploadName(name)}`;

export class UploadGuard {
  private readonly starts = new Map<string, number[]>();
  private readonly active = new Map<string, number>();
  private total = 0;

  constructor(private readonly now: () => number = Date.now) {}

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
