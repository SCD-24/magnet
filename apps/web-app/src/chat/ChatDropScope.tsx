import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type { DropZone } from '../files/useDropZone';
import { Paperclip } from './AttachmentTray';
import type { ComposerTray } from './useAttachments';

type Handlers = DropZone['handlers'];

/** What a composer gets from the chat it sits in. */
export interface DropScope {
  /** The chat's element, once mounted: where the overlay is drawn. */
  element: HTMLElement | null;
  /** The handlers the chat forwards its drag events to; a composer sets them while it is mounted. */
  target: RefObject<Handlers | null>;
  /** The composer's file picker for a button inside a reply; undefined while it takes no files. */
  picker: AttachPicker | undefined;
  /** Sets or clears the picker; a composer does it while it is mounted. */
  setPicker: (picker: AttachPicker | undefined) => void;
}

/** What a button inside an agent reply may do to the composer of its chat. */
export interface AttachPicker {
  /** Opens the file picker, or shows the refusal line while a command refuses files. */
  open: () => void;
  /** Files are refused now (a command that opens another chat is running). */
  blocked: boolean;
}

const ScopeContext = createContext<DropScope | undefined>(undefined);

/**
 * The chat's drop scope, if the composer sits inside one. Without one (the loading skeleton, a
 * composer on its own) the composer's own box is the drop target.
 * @returns the scope, or undefined.
 */
export function useDropScope(): DropScope | undefined {
  return useContext(ScopeContext);
}

/** Props of ChatDropScope. */
export interface ChatDropScopeProps {
  'aria-label': string;
  children: ReactNode;
}

/**
 * The conversation column of a chat. Files dragged anywhere over it (thread or composer, not the
 * header) go to the composer inside it; the composer draws the overlay.
 * @param props - the section's label and its children.
 * @returns the `conversation` section.
 */
export function ChatDropScope({ 'aria-label': label, children }: ChatDropScopeProps) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const target = useRef<Handlers | null>(null);
  const [picker, setPicker] = useState<AttachPicker>();
  const scope = useMemo(() => ({ element, target, picker, setPicker }), [element, picker]);
  return (
    <section
      className="conversation"
      aria-label={label}
      ref={setElement}
      onDragEnter={(event) => target.current?.onDragEnter(event)}
      onDragOver={(event) => target.current?.onDragOver(event)}
      onDragLeave={(event) => target.current?.onDragLeave(event)}
      onDrop={(event) => target.current?.onDrop(event)}
    >
      <ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider>
    </section>
  );
}

/**
 * Hands the composer's drop handlers to the chat while the composer is mounted.
 * @param scope - the chat's scope, or undefined outside one.
 * @param handlers - the composer's drop handlers, none while it takes no files.
 */
export function useForwardDrops(
  scope: DropScope | undefined,
  handlers: Handlers | undefined,
): void {
  const target = scope?.target;
  useEffect(() => {
    if (!target) return undefined;
    target.current = handlers ?? null;
    return () => {
      target.current = null;
    };
  }, [target, handlers]);
}

/**
 * Hands the composer's file picker to the chat while the composer is mounted and takes files.
 * @param scope - the chat's scope, or undefined outside one.
 * @param picker - the picker, none while the composer takes no files.
 */
export function useForwardPicker(
  scope: DropScope | undefined,
  picker: AttachPicker | undefined,
): void {
  const setPicker = scope?.setPicker;
  useEffect(() => {
    if (!setPicker) return undefined;
    setPicker(picker);
    return () => setPicker(undefined);
  }, [setPicker, picker]);
}

/**
 * The file picker of the composer in this chat, for the button an agent reply can show.
 * @returns the picker, or undefined outside a chat or while its composer takes no files.
 */
export function useAttachPicker(): AttachPicker | undefined {
  return useContext(ScopeContext)?.picker;
}

/** Props of DropOverlay. */
export interface DropOverlayProps {
  scope: DropScope | undefined;
  /** Files are being dragged over the chat and the composer would take them. */
  show: boolean;
}

/**
 * The "drop to attach" cue over the whole chat. It takes no pointer events, so the drag events
 * keep reaching the elements underneath and bubble to the chat; it is a cue for the pointer only.
 * @param props - the scope to draw in and whether to show.
 * @returns a portal into the chat, or nothing.
 */
export function DropOverlay({ scope, show }: DropOverlayProps) {
  const element = scope?.element;
  if (!show || !element) return null;
  return createPortal(
    <div className="chat-drop-overlay" aria-hidden="true">
      <Paperclip size={24} />
      <p className="chat-drop-title">Drop files to attach</p>
      <p className="chat-drop-hint">Agents can read them.</p>
    </div>,
    element,
  );
}

/**
 * How a composer takes drops. Inside a chat the whole conversation is the target and the box
 * binds nothing (both would add a file twice); alone, the box is the target.
 * @param files - the composer's tray controls.
 * @returns the box's drop handlers and class, and the overlay element.
 */
export function useChatDrop(files: ComposerTray) {
  const scope = useDropScope();
  useForwardDrops(scope, files.dropHandlers);
  // Not while files are refused: the refusal line says why instead.
  const taking = files.dragging && files.block.command === undefined;
  return {
    handlers: scope ? undefined : files.dropHandlers,
    highlighted: taking && scope === undefined,
    overlay: <DropOverlay scope={scope} show={taking} />,
  };
}
