import { useRef, useState, type DragEvent } from 'react';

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

function handlersFor(
  { depth, setDragging }: Counter,
  onFiles: (files: File[]) => void,
): DropZone['handlers'] {
  const move = (delta: number): void => {
    depth.current = Math.max(0, depth.current + delta);
    setDragging(depth.current > 0);
  };
  return {
    onDragEnter: (event) => carriesFiles(event) && move(1),
    onDragOver: (event) => carriesFiles(event) && event.preventDefault(),
    onDragLeave: (event) => carriesFiles(event) && move(-1),
    onDrop: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth.current = 0;
      setDragging(false);
      onFiles(Array.from(event.dataTransfer.files));
    },
  };
}

/**
 * Accepts files dropped on an element; counts enter/leave pairs so crossing child elements does
 * not flicker the highlight.
 * @param onFiles - receives the dropped files.
 * @returns the dragging flag and the handlers.
 */
export function useDropZone(onFiles: (files: File[]) => void): DropZone {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  return { dragging, handlers: handlersFor({ depth, setDragging }, onFiles) };
}
