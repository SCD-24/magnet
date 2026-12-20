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

const FALLBACK_NAME = 'image';

function openModal(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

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

function useOpenOnMount(
  dialog: RefObject<HTMLDialogElement | null>,
  focus: RefObject<HTMLElement | null>,
) {
  useScrollLock();
  useEffect(() => {
    if (!dialog.current) return;
    openModal(dialog.current);
    focus.current?.focus();
  }, [dialog, focus]);
}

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
    event.stopPropagation();
    if ((event.target as HTMLElement).hasAttribute('data-dismiss')) close();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
    if (event.key !== 'Escape') return;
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

function ImageViewer({ url, name, onClose }: ViewerProps) {
  const { dialog, closeButton, close, onClick, onKeyDown } = useViewerDialog(onClose);
  return createPortal(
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
  url: string;
  alt: string;
  name?: string;
  className?: string;
  buttonStyle?: CSSProperties;
  imgStyle?: CSSProperties;
}

export function ViewableImage(props: ViewableImageProps) {
  const { url, alt, name, className, buttonStyle, imgStyle } = props;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = (): void => {
    setOpen(false);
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
