import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

/** Shown, and used as the saved name, when an image has no usable name. */
const FALLBACK_NAME = 'image';

/** Opens the dialog modally; a browser without showModal still shows it, just not as a modal. */
function openModal(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

/** Locks page scroll while the viewer is open and gives it back as it was. */
function useScrollLock(): void {
  useEffect(() => {
    const { body } = document;
    const previous = body.style.overflow;
    body.style.overflow = 'hidden';
    return () => {
      body.style.overflow = previous;
    };
  }, []);
}

interface ViewerProps {
  url: string;
  name: string;
  onClose: () => void;
}

/** Opens the dialog on mount and puts focus on Close. */
function useOpenOnMount(
  dialog: RefObject<HTMLDialogElement | null>,
  focus: RefObject<HTMLElement | null>,
) {
  useScrollLock();
  useEffect(() => {
    if (!dialog.current) return;
    openModal(dialog.current);
    // Close first, not the first link: Enter right after opening must not start a download.
    focus.current?.focus();
  }, [dialog, focus]);
}

/** The dialog's refs, how it closes and its event handlers. */
function useViewerDialog(onClose: () => void) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useOpenOnMount(dialog, closeButton);
  const close = (): void => {
    const element = dialog.current;
    if (element && typeof element.close === 'function') element.close();
    else onClose();
  };
  const onClick = (event: MouseEvent<HTMLDialogElement>): void => {
    // Keep the click from reaching the message the viewer was opened from.
    event.stopPropagation();
    if ((event.target as HTMLElement).hasAttribute('data-dismiss')) close();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
    if (event.key !== 'Escape') return;
    // Closes only the viewer: nothing behind it (a settings dialog, the composer) also sees Escape.
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  return { dialog, closeButton, close, onClick, onKeyDown };
}

function ViewerLinks({ url, name }: { url: string; name: string }) {
  return (
    <>
      <a className="button button-primary image-viewer-action" href={url} download={name}>
        Download
      </a>
      <a
        className="button image-viewer-action"
        href={url}
        target="_blank"
        rel="noopener noreferrer"
      >
        Open in new tab
      </a>
    </>
  );
}

function ViewerBar(props: {
  url: string;
  name: string;
  close: () => void;
  closeButton: RefObject<HTMLButtonElement | null>;
}) {
  const { url, name, close, closeButton } = props;
  return (
    <header className="image-viewer-bar">
      <span className="image-viewer-name" title={name}>
        {name}
      </span>
      <ViewerLinks url={url} name={name} />
      <button
        ref={closeButton}
        type="button"
        className="button image-viewer-action"
        onClick={close}
      >
        Close
      </button>
    </header>
  );
}

/**
 * Full-window view of one image in a native modal dialog. The browser traps focus, makes the page
 * behind it inert and closes it on Escape; a click outside the picture, or the Close button, closes
 * it too. The picture is scaled to fit and never scrolls the page sideways.
 * @param props - the image's object URL, the name shown and saved, and the close callback.
 * @returns the dialog, rendered on the body.
 */
function ImageViewer({ url, name, onClose }: ViewerProps) {
  const { dialog, closeButton, close, onClick, onKeyDown } = useViewerDialog(onClose);
  return createPortal(
    // The backdrop click is a pointer shortcut: Escape and the Close button do the same by keyboard.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <dialog
      ref={dialog}
      className="image-viewer"
      aria-label={`Image preview: ${name}`}
      data-dismiss=""
      onClick={onClick}
      onKeyDown={onKeyDown}
      onClose={onClose}
    >
      <ViewerBar url={url} name={name} close={close} closeButton={closeButton} />
      <div className="image-viewer-stage" data-dismiss="">
        <img className="image-viewer-image" src={url} alt={name} />
      </div>
    </dialog>,
    document.body,
  );
}

interface ViewableImageProps {
  /** Object URL of the already loaded image bytes (an allowlisted image type only). */
  url: string;
  /** Alt text of the picture, also its name in the thumbnail's accessible name. */
  alt: string;
  /** File name shown in the viewer and used when the picture is downloaded. */
  name?: string;
  className?: string;
  buttonStyle?: CSSProperties;
  imgStyle?: CSSProperties;
}

/**
 * An image thumbnail that opens the full image in a viewer when it is clicked (or activated with
 * Enter or Space). It never downloads by itself: Download is a button inside the viewer. Focus
 * returns to the thumbnail when the viewer closes.
 * @param props - the image URL, alt text, file name and optional styling.
 * @returns the thumbnail button and, while open, the viewer.
 */
export function ViewableImage(props: ViewableImageProps) {
  const { url, alt, name, className, buttonStyle, imgStyle } = props;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = (): void => {
    setOpen(false);
    // Not every browser focuses a button on click, so the browser's own restore may miss it.
    trigger.current?.focus();
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={className}
        style={buttonStyle}
        aria-haspopup="dialog"
        aria-label={`View image: ${alt}`}
        onClick={() => setOpen(true)}
      >
        <img src={url} alt={alt} style={imgStyle} />
      </button>
      {open && <ImageViewer url={url} name={name || alt || FALLBACK_NAME} onClose={close} />}
    </>
  );
}
