import { createContext, useContext } from 'react';
import type { SharedFilesApi } from '../sharedFilesApi';

/** What a chat reply needs to show a user's shared image inline. */
export interface SharedImageAccess {
  /** Authenticated shared-files client the image bytes are loaded with. */
  api: SharedFilesApi;
  /** Opens the Shared files view. */
  openFiles: () => void;
}

const SharedImageContext = createContext<SharedImageAccess | undefined>(undefined);

/** Supplies the shared-files client to images deep in the tree (chat replies). */
export const SharedImageProvider = SharedImageContext.Provider;

/**
 * The shared-files access, when the app provides one.
 * @returns the access, or undefined outside the app (shared images then render as links).
 */
export function useSharedImageAccess(): SharedImageAccess | undefined {
  return useContext(SharedImageContext);
}
