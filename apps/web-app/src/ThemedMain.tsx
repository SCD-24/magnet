import type { ReactNode } from 'react';
import { strayFileDrop } from './chat/strayFileDrop';
import { ThemeProvider } from './theme/ThemeProvider';
import type { PreferencesApi } from './theme/preferencesApi';

/**
 * The app's `<main>`, inside the theme provider when preferences are available. It cancels file
 * drags that nothing took, so a file dropped outside a composer or drop zone (settings, shared
 * files, dialogs) does not open in the tab (#1259). Handlers lower down run first.
 * @param props - preferences api, whether the session is ready, and the page.
 * @returns the themed main element.
 */
export function ThemedMain(props: { api?: PreferencesApi; ready: boolean; children: ReactNode }) {
  const { api, ready, children } = props;
  const main = (
    <main className="app" {...strayFileDrop}>
      {children}
    </main>
  );
  if (!api) return main;
  return (
    <ThemeProvider api={api} ready={ready}>
      {main}
    </ThemeProvider>
  );
}
