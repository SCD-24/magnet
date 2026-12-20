export const HANDLE_MIN = 3;
export const HANDLE_MAX = 32;
export const TITLE_MAX = 80;

const HANDLE_CHARS = /^[a-z0-9-]+$/;
const EDGE_HYPHEN = /^-|-$/;

export function validateHandle(handle: string): string | null {
  if (handle.length < HANDLE_MIN || handle.length > HANDLE_MAX) {
    return `Use ${HANDLE_MIN}-${HANDLE_MAX} characters.`;
  }
  if (!HANDLE_CHARS.test(handle)) return 'Use lowercase letters, digits and hyphens only.';
  if (EDGE_HYPHEN.test(handle)) return 'Do not start or end with a hyphen.';
  return null;
}
