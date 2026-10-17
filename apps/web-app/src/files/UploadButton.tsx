import { useRef } from 'react';

/** Props of UploadButton. */
export interface UploadButtonProps {
  onFiles: (files: File[]) => void;
  /** Accent style, for the call to action of the empty state. */
  primary: boolean;
}

/**
 * Button that opens the file picker (multiple files) and hands the picks to `onFiles`.
 * @param props - callback and style.
 * @returns the button and its hidden input.
 */
export function UploadButton({ onFiles, primary }: UploadButtonProps) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className={primary ? 'button button-primary' : 'button'}
        onClick={() => input.current?.click()}
      >
        Upload files
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        data-testid="files-input"
        onChange={(event) => {
          onFiles(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
        }}
      />
    </>
  );
}
