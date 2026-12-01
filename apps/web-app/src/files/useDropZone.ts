import { useEffect, useRef, useState, type DragEvent } from 'react';

/** Drag-and-drop state and the handlers to spread on the drop target. */
export interface DropZone {
  dragging: boolean;
  handlers: {
    onDragEnter: (event: DragEvent) => void;
    onDragOver: (event: DragEvent) => void;
    onDragLeave: (event: DragEvent) => void;
    onDrop: (event: DragEvent) => void;
  };
}

function carriesFiles(event: DragEvent): boolean {
  return event.dataTransfer.types.includes('Files');
}

interface Counter {
  depth: { current: number };
  setDragging: (dragging: boolean) => void;
}

/** A drop target that takes no files for now: it says so instead of taking them. */
export interface DropRefusal {
  active: boolean;
  /** Called when files are dragged over the target, and again if they are dropped on it. */
  refuse: () => void;
}

/** Lets the drop happen; a refused one shows the not-allowed cursor. */
function allowOrNot(event: DragEvent, refusing: boolean): void {
  event.preventDefault();
  if (refusing) event.dataTransfer.dropEffect = 'none';
}

/** Counts a drag in or out; a refusing target says why the first time files come over it. */
function counter({ depth, setDragging }: Counter, refusal?: DropRefusal) {
  return (delta: number): void => {
    const before = depth.current;
    depth.current = Math.max(0, before + delta);
    setDragging(depth.current > 0);
    // A refused drop never fires `drop` (the browser fires `dragleave`), so say why on entering.
    if (refusal?.active === true && before === 0 && depth.current > 0) refusal.refuse();
  };
}

function handlersFor(
  { depth, setDragging }: Counter,
  onFiles: (files: File[]) => void,
  refusal?: DropRefusal,
): DropZone['handlers'] {
  const move = counter({ depth, setDragging }, refusal);
  const refusing = refusal?.active === true;
  return {
    onDragEnter: (event) => carriesFiles(event) && move(1),
    onDragOver: (event) => carriesFiles(event) && allowOrNot(event, refusing),
    onDragLeave: (event) => carriesFiles(event) && move(-1),
    onDrop: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth.current = 0;
      setDragging(false);
      if (refusing) refusal.refuse();
      else onFiles(Array.from(event.dataTransfer.files));
    },
  };
}

/**
 * Accepts files dropped on an element; counts enter/leave pairs so crossing child elements does
 * not flicker the highlight.
 * @param onFiles - receives the dropped files.
 * @param refusal - while active, files are not taken: the target says why, and shows the
 * not-allowed cursor.
 * @returns the dragging flag and the handlers.
 */
export function useDropZone(onFiles: (files: File[]) => void, refusal?: DropRefusal): DropZone {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  // A drag cancelled with Esc, or dropped somewhere else, may leave the count above zero.
  useEffect(() => {
    if (!dragging) return undefined;
    const reset = (): void => {
      depth.current = 0;
      setDragging(false);
    };
    window.addEventListener('dragend', reset);
    window.addEventListener('drop', reset);
    return () => {
      window.removeEventListener('dragend', reset);
      window.removeEventListener('drop', reset);
    };
  }, [dragging]);
  return { dragging, handlers: handlersFor({ depth, setDragging }, onFiles, refusal) };
}
