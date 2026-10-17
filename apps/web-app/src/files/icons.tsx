const FOLDER_PATH =
  'M1.5 4.5a1 1 0 0 1 1-1h3.4l1.4 1.5h5.2a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z';
const FILE_PATH = 'M3.5 1.5h5.5l3.5 3.5v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-11.5a1 1 0 0 1 1-1z';

function Icon({ path }: { path: string }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * Folder glyph.
 * @returns the icon.
 */
export function FolderIcon() {
  return <Icon path={FOLDER_PATH} />;
}

/**
 * File glyph.
 * @returns the icon.
 */
export function FileIcon() {
  return <Icon path={FILE_PATH} />;
}
