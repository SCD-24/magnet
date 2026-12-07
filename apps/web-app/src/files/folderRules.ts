import { AGENTS_FOLDER, ROOMS_FOLDER, joinPath } from './folders';

/** Longest folder or file name, in UTF-8 bytes. */
const MAX_SEGMENT_BYTES = 255;
/** Longest whole path, in UTF-8 bytes. */
const MAX_PATH_BYTES = 1024;
/** Most segments in a path, file name included. */
const MAX_SEGMENTS = 32;
const LAST_C0 = 0x1f;
const FIRST_DEL = 0x7f;
const LAST_C1 = 0x9f;
const hasControlChar = (text: string): boolean =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= LAST_C0 || (code >= FIRST_DEL && code <= LAST_C1);
  });
const UPLOADS_FOLDER = 'uploads';

/** Names already used in the parent folder, files and folders alike. */
export interface Siblings {
  names: string[];
}

const TWO_BYTE_MAX = 0x7ff;
const THREE_BYTE_MAX = 0xffff;
const ONE_BYTE_MAX = 0x7f;
const ONE_BYTE = 1;
const TWO_BYTES = 2;
const THREE_BYTES = 3;
const FOUR_BYTES = 4;

/** UTF-8 length of a string, counted by code point so it needs no TextEncoder. */
function byteLength(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= ONE_BYTE_MAX) bytes += ONE_BYTE;
    else if (code <= TWO_BYTE_MAX) bytes += TWO_BYTES;
    else bytes += code <= THREE_BYTE_MAX ? THREE_BYTES : FOUR_BYTES;
  }
  return bytes;
}

function shapeProblem(name: string): string {
  if (name === '') return 'Enter a folder name.';
  if (name.includes('/') || name.includes('\\')) return "A folder name can't contain / or \\.";
  if (name === '.' || name === '..') return "A folder name can't be . or ..";
  if (hasControlChar(name)) return "A folder name can't contain control characters.";
  return '';
}

function lengthProblem(name: string, parent: string): string {
  if (byteLength(name) > MAX_SEGMENT_BYTES) return 'Use at most 255 characters.';
  const path = joinPath(parent, name);
  if (byteLength(path) > MAX_PATH_BYTES) return 'This path is too long. Use a shorter name.';
  // The new folder holds at least a file, so its path plus a file name must fit.
  if (path.split('/').length + 1 > MAX_SEGMENTS) return 'Folders are nested too deeply.';
  return '';
}

/**
 * Checks a new folder name.
 * @param name - the name typed by the user.
 * @param parent - parent folder path; '' is the root.
 * @param siblings - names already in the parent.
 * @returns '' when the name is fine, else a plain-sentence reason.
 */
export function validateFolderName(name: string, parent: string, siblings: Siblings): string {
  const clean = name.normalize('NFC');
  const problem = shapeProblem(clean) || lengthProblem(clean, parent);
  if (problem) return problem;
  const lower = clean.toLowerCase();
  if (siblings.names.some((other) => other.normalize('NFC').toLowerCase() === lower)) {
    return `A folder or file named ${name} already exists here.`;
  }
  return '';
}

function underUploads(folder: string): boolean {
  return folder === UPLOADS_FOLDER || folder.startsWith(`${UPLOADS_FOLDER}/`);
}

/** The agents and rooms roots: their own folders, which the user may not add to. */
function isAppRoot(folder: string): boolean {
  return folder === AGENTS_FOLDER || folder === ROOMS_FOLDER;
}

/** Whether the user may create a folder inside `parent`. */
export function canCreateFolderIn(parent: string): boolean {
  return !underUploads(parent) && !isAppRoot(parent);
}

/** Whether a file may be moved into `folder`. */
export function canMoveInto(folder: string): boolean {
  return !underUploads(folder) && !isAppRoot(folder);
}
