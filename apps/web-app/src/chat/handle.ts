/**
 * Formats an agent handle for display, with exactly one leading @.
 * @param handle - the stored handle.
 * @returns the @handle text.
 */
export function formatHandle(handle: string): string {
  return `@${handle.replace(/^@+/, '')}`;
}
