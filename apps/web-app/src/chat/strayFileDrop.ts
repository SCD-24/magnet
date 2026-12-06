import type { DragEvent } from 'react';

/** The drag handlers that keep a stray file drop from opening the file; spread on an element. */
export interface StrayFileDrop {
  onDragOver: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
}

function carriesFiles(event: DragEvent): boolean {
  return event.dataTransfer.types.includes('Files');
}

/**
 * A file drag nobody took: not over a composer that accepts files (it prevents the default
 * itself, on the way up to here). Text, link and in-app drags are not file drags.
 */
function isStray(event: DragEvent): boolean {
  return carriesFiles(event) && !event.defaultPrevented;
}

/**
 * Handlers for an element, not the window: the app's `<main>` (ThemedMain, so settings, shared
 * files and dialogs are covered) and the chat view (rail, header, conversation, panel). A file
 * dropped where nothing takes it would make the browser open it in the tab and leave the app: the
 * drop is cancelled and the cursor says it is not allowed. A composer that takes files, or
 * refuses them with its own note, has already handled the event and is left alone. Refs #1259.
 */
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
