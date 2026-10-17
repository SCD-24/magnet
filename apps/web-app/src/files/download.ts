import type { DownloadedFile } from '../sharedFilesApi';

/**
 * Saves a downloaded file through a temporary link, so the browser's save flow runs.
 * @param file - the bytes and the suggested name.
 */
export function saveFile(file: DownloadedFile): void {
  const url = URL.createObjectURL(file.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
