/** Longest accepted path, in UTF-8 bytes (matches the 0026 CHECK on computer.shared_file.path). */
export const MAX_SHARED_PATH_BYTES = 1024;
/** Longest single path segment, in UTF-8 bytes (a common filesystem limit). */
export const MAX_SHARED_SEGMENT_BYTES = 255;
/** Deepest accepted nesting (segments, file name included). */
export const MAX_SHARED_PATH_DEPTH = 32;

/** Why a shared path was rejected. */
export type SharedPathErrorCode =
  | 'empty'
  | 'absolute'
  | 'trailing_slash'
  | 'empty_segment'
  | 'dot_segment'
  | 'backslash'
  | 'control_character'
  | 'segment_too_long'
  | 'path_too_long'
  | 'too_deep';

/** Thrown by {@link normalizeSharedPath} for a path outside the shared folder rules. */
export class SharedPathError extends Error {
  readonly code: SharedPathErrorCode;

  constructor(code: SharedPathErrorCode, message: string) {
    super(message);
    this.name = 'SharedPathError';
    this.code = code;
  }
}

// eslint-disable-next-line no-control-regex -- control characters are exactly what is rejected.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const byteLength = (s: string): number => Buffer.byteLength(s, 'utf8');

function checkSegment(segment: string): void {
  if (segment === '') throw new SharedPathError('empty_segment', 'path has an empty segment');
  if (segment === '.' || segment === '..') {
    throw new SharedPathError('dot_segment', 'path has a "." or ".." segment');
  }
  if (byteLength(segment) > MAX_SHARED_SEGMENT_BYTES) {
    throw new SharedPathError(
      'segment_too_long',
      `path segment exceeds ${MAX_SHARED_SEGMENT_BYTES} bytes`,
    );
  }
}

function checkWhole(path: string): void {
  if (path === '') throw new SharedPathError('empty', 'path is empty');
  if (path.includes('\\')) throw new SharedPathError('backslash', 'path contains a backslash');
  if (CONTROL.test(path)) {
    throw new SharedPathError('control_character', 'path contains a control character');
  }
  if (path.startsWith('/')) throw new SharedPathError('absolute', 'path must be relative');
  if (path.endsWith('/')) throw new SharedPathError('trailing_slash', 'path ends with a slash');
  if (byteLength(path) > MAX_SHARED_PATH_BYTES) {
    throw new SharedPathError('path_too_long', `path exceeds ${MAX_SHARED_PATH_BYTES} bytes`);
  }
}

/**
 * Validate and canonicalise a path inside the shared folder.
 * Rules: NFC-normalised; relative (no leading `/`); `/`-separated with no empty, `.` or `..`
 * segments; no backslashes or control characters; at most 1024 bytes, 255 bytes per segment and
 * 32 segments.
 * @param input - path as supplied by a user or agent.
 * @returns the NFC-normalised path.
 * @throws SharedPathError when a rule is broken.
 */
export function normalizeSharedPath(input: string): string {
  const path = input.normalize('NFC');
  checkWhole(path);
  const segments = path.split('/');
  if (segments.length > MAX_SHARED_PATH_DEPTH) {
    throw new SharedPathError('too_deep', `path exceeds ${MAX_SHARED_PATH_DEPTH} segments`);
  }
  segments.forEach(checkSegment);
  return path;
}
