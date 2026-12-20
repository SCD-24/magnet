export function formatHandle(handle: string): string {
  return `@${handle.replace(/^@+/, '')}`;
}
