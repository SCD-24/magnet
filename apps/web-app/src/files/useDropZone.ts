import { useEffect, useRef, useState, type DragEvent } from 'react';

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

export interface DropRefusal {
  active: boolean;
  refuse: () => void;
}

function allowOrNot(event: DragEvent, refusing: boolean): void {
  event.preventDefault();
  if (refusing) event.dataTransfer.dropEffect = 'none';
}

function counter({ depth, setDragging }: Counter, refusal?: DropRefusal) {
  return (delta: number): void => {
    const before = depth.current;
    depth.current = Math.max(0, before + delta);
    setDragging(depth.current > 0);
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

export function useDropZone(onFiles: (files: File[]) => void, refusal?: DropRefusal): DropZone {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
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
