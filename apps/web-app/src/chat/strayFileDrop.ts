import type { DragEvent } from 'react';

export interface StrayFileDrop {
  onDragOver: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
}

function carriesFiles(event: DragEvent): boolean {
  return event.dataTransfer.types.includes('Files');
}

function isStray(event: DragEvent): boolean {
  return carriesFiles(event) && !event.defaultPrevented;
}

export const strayFileDrop: StrayFileDrop = {
  onDragOver: (event) => {
    if (!isStray(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  },
  onDrop: (event) => {
    if (isStray(event)) event.preventDefault();
  },
};
