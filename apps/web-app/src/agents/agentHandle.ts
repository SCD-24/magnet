/** Shortest handle the API accepts. */
export const HANDLE_MIN = 3;
/** Longest handle the API accepts. */
export const HANDLE_MAX = 32;
/** Longest title the API accepts. */
export const TITLE_MAX = 80;

const HANDLE_CHARS = /^[a-z0-9-]+$/;
const EDGE_HYPHEN = /^-|-$/;

/**
 * Checks a handle against the API rule: 3-32 lowercase letters, digits or hyphens, with no
 * hyphen at either end. A leading @ is not part of the input.
 * @param handle - the text typed in the Handle field.
 * @returns an error message, or null when the handle is valid.
 */
export function validateHandle(handle: string): string | null {
  if (handle.length < HANDLE_MIN || handle.length > HANDLE_MAX) {
    return `Use ${HANDLE_MIN}-${HANDLE_MAX} characters.`;
  }
  if (!HANDLE_CHARS.test(handle)) return 'Use lowercase letters, digits and hyphens only.';
  if (EDGE_HYPHEN.test(handle)) return 'Do not start or end with a hyphen.';
  return null;
}
