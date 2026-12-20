import { createContext, useContext } from 'react';
import type { SharedFilesApi } from '../sharedFilesApi';

export interface SharedImageAccess {
  api: SharedFilesApi;
  openFiles: () => void;
}

const SharedImageContext = createContext<SharedImageAccess | undefined>(undefined);

export const SharedImageProvider = SharedImageContext.Provider;

export function useSharedImageAccess(): SharedImageAccess | undefined {
  return useContext(SharedImageContext);
}
