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

export interface DropScope {
  element: HTMLElement | null;
  target: RefObject<Handlers | null>;
  picker: AttachPicker | undefined;
  setPicker: (picker: AttachPicker | undefined) => void;
}

export interface AttachPicker {
  open: () => void;
  blocked: boolean;
}

const ScopeContext = createContext<DropScope | undefined>(undefined);

export function useDropScope(): DropScope | undefined {
  return useContext(ScopeContext);
}

export interface ChatDropScopeProps {
  'aria-label': string;
  children: ReactNode;
}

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

export function useAttachPicker(): AttachPicker | undefined {
  return useContext(ScopeContext)?.picker;
}

export interface DropOverlayProps {
  scope: DropScope | undefined;
  show: boolean;
}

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

export function useChatDrop(files: ComposerTray) {
  const scope = useDropScope();
  useForwardDrops(scope, files.dropHandlers);
  const taking = files.dragging && files.block.command === undefined;
  return {
    handlers: scope ? undefined : files.dropHandlers,
    highlighted: taking && scope === undefined,
    overlay: <DropOverlay scope={scope} show={taking} />,
  };
}
